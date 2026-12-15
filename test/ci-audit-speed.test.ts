import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ciAuditMain } from '../lib/ci-audit/cli';
import { summarizeChecks } from '../lib/ci-audit/check-summary';
import { applyWaivers, initConfigFile, loadWorktreeConfig } from '../lib/ci-audit/config';
import { runCi12Static } from '../lib/ci-audit/checks/ci12-serialized-dag';
import { isJobExcludedByPrIf } from '../lib/ci-audit/checks/pr-scope';
import { runDiffAudit, runStaticAudit } from '../lib/ci-audit/checks/registry';
import { neutralizeMarkdownLinks, renderTextReport, sanitizeReportForPublic } from '../lib/ci-audit/report';
import { extractSnapshotsFromText, formatSnapshotMarker } from '../lib/ci-audit/snapshot';
import { analyzeRepoSpeed } from '../lib/ci-audit/speed';
import { collectRecentRunsBounded, validateRepoSlug } from '../lib/ci-audit/speed-collect';
import { identifyGatingYamlJobIds, solveDagCriticalPath } from '../lib/ci-audit/speed-dag';
import { escapeMarkdownTableCell, formatSpeedSummaryLine, renderSpeedMarkdownSection } from '../lib/ci-audit/speed-report';
import { classifyStepBucket, compileSetupStepPattern, parseShardIdentityLinear } from '../lib/ci-audit/speed-steps';
import { CiAuditError, DEFAULT_THRESHOLDS, type AuditReport, type CheckSummary, type Finding } from '../lib/ci-audit/types';
import { parseWorkflowYaml } from '../lib/ci-audit/yaml';
import {
  FetchGitHubTransport,
  HistoryDiskCache,
  jobAttemptCacheKey,
  type HistoryJob,
  type HistoryRun,
  type HistoryTransport,
  type TransportResponse,
} from '../lib/github-actions-history';
import { spawnSync } from '../lib/spawn-sync';

const ROOT = path.resolve(import.meta.dir, '..');
const tmpDirs: string[] = [];
let prevGlobalStateRoot: string | undefined;
beforeAll(() => {
  prevGlobalStateRoot = process.env.GSTACK_STATE_ROOT;
  process.env.GSTACK_STATE_ROOT = makeDir('ci-speed-global-state-');
});
afterAll(() => {
  if (prevGlobalStateRoot === undefined) delete process.env.GSTACK_STATE_ROOT;
  else process.env.GSTACK_STATE_ROOT = prevGlobalStateRoot;
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

/** Seeds a repo holding the workflow; headShas are 6 distinct commits that all carry the same workflow bytes. */
function commitWorkflowRepo(relPath: string, yamlText: string): { repoRoot: string; headSha: string; headShas: string[] } {
  const repoRoot = makeDir('ci-speed-verified-wf-');
  expect(gitRun(repoRoot, ['init', '-b', 'main']).status).toBe(0);
  expect(gitRun(repoRoot, ['config', 'user.email', 'test@example.com']).status).toBe(0);
  expect(gitRun(repoRoot, ['config', 'user.name', 'Test']).status).toBe(0);
  writeFiles(repoRoot, { [relPath]: yamlText });
  expect(gitRun(repoRoot, ['add', '.']).status).toBe(0);
  expect(gitRun(repoRoot, ['commit', '-m', 'seed workflow']).status).toBe(0);
  const headSha = gitRun(repoRoot, ['rev-parse', 'HEAD']).stdout.trim();
  const headShas = [headSha];
  for (let i = 1; i < 6; i++) {
    expect(gitRun(repoRoot, ['commit', '--allow-empty', '-m', `empty ${i}`]).status).toBe(0);
    headShas.push(gitRun(repoRoot, ['rev-parse', 'HEAD']).stdout.trim());
  }
  return { repoRoot, headSha, headShas };
}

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

function gitRun(cwd: string, args: string[], extraEnv?: Record<string, string>): { status: number; stdout: string; stderr: string } {
  const r = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    timeout: 15_000,
    env: { ...process.env, ...extraEnv },
  });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function isoAt(baseMs: number, offsetSec: number): string {
  return new Date(baseMs + offsetSec * 1000).toISOString();
}

function makeRun(p: {
  id: number;
  workflowId?: number;
  workflowPath?: string;
  name?: string;
  headSha: string;
  event?: string;
  conclusion?: string | null;
  runAttempt?: number;
  baseMs: number;
  elapsedS: number;
}): HistoryRun {
  return {
    id: p.id,
    workflow_id: p.workflowId ?? 1,
    workflow_path: p.workflowPath ?? '.github/workflows/ci.yml',
    name: p.name ?? 'CI',
    head_sha: p.headSha,
    head_branch: 'feat/test',
    head_repository_full_name: 'acme/app',
    event: p.event ?? 'pull_request',
    status: 'completed',
    conclusion: p.conclusion === undefined ? 'success' : p.conclusion,
    run_attempt: p.runAttempt ?? 1,
    created_at: isoAt(p.baseMs, 0),
    run_started_at: isoAt(p.baseMs, 0),
    updated_at: isoAt(p.baseMs, p.elapsedS),
    pull_requests: [1],
  };
}

function makeJob(p: {
  id: number;
  runId: number;
  attempt?: number;
  workflowName?: string;
  name: string;
  conclusion?: string | null;
  baseMs: number;
  createdOffsetS?: number;
  startOffsetS: number | null;
  endOffsetS: number | null;
  labels?: string[];
  steps?: Array<{ number: number; name: string; startOffsetS: number | null; endOffsetS: number | null; conclusion?: string | null }>;
}): HistoryJob {
  return {
    id: p.id,
    run_id: p.runId,
    run_attempt: p.attempt ?? 1,
    workflow_name: p.workflowName ?? 'CI',
    name: p.name,
    status: 'completed',
    conclusion: p.conclusion === undefined ? 'success' : p.conclusion,
    created_at: p.createdOffsetS === undefined ? isoAt(p.baseMs, 0) : isoAt(p.baseMs, p.createdOffsetS),
    started_at: p.startOffsetS === null ? null : isoAt(p.baseMs, p.startOffsetS),
    completed_at: p.endOffsetS === null ? null : isoAt(p.baseMs, p.endOffsetS),
    labels: p.labels ?? ['ubuntu-24.04'],
    steps: p.steps?.map((st) => ({
      number: st.number,
      name: st.name,
      conclusion: st.conclusion === undefined ? 'success' : st.conclusion,
      started_at: st.startOffsetS === null ? null : isoAt(p.baseMs, st.startOffsetS),
      completed_at: st.endOffsetS === null ? null : isoAt(p.baseMs, st.endOffsetS),
    })),
  };
}

describe('Suite A: Static speed checks (CI-10..CI-14 + standard-PR CI-04)', () => {
  test('CI-10 flags fetch-depth: 0 on PR jobs, passes depth 1 / filter, and downgrades offline blob consumers to info', () => {
    const dir = makeDir('ci-speed-ci10-');
    writeFiles(dir, {
      '.github/workflows/pr.yml': [
        'name: PR',
        'on: pull_request',
        'jobs:',
        '  bad-num:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '        with:',
        '          fetch-depth: 0',
        '      - run: echo test',
        '  bad-str:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '        with:',
        '          fetch-depth: "0"',
        '  ok-filtered:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '        with:',
        '          fetch-depth: 0',
        '          filter: blob:none',
        '  ok-shallow:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '        with:',
        '          fetch-depth: 1',
        '  blob-consumer:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '        with:',
        '          fetch-depth: 0',
        '      - run: gstack-ci-audit diff --base origin/main',
        '  deploy:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    environment: production',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '        with:',
        '          fetch-depth: 0',
      ].join('\n'),
    });

    const { report } = runStaticAudit({ repoRoot: dir, todayIsoDate: '2026-12-08' });
    const ci10 = report.findings.filter((f) => f.id === 'CI-10');
    expect(ci10.map((f) => f.key_path).sort()).toEqual([
      'jobs.bad-num.steps[0].with.fetch-depth',
      'jobs.bad-str.steps[0].with.fetch-depth',
      'jobs.blob-consumer.steps[0].with.fetch-depth',
    ]);
    expect(ci10.find((f) => f.key_path === 'jobs.bad-num.steps[0].with.fetch-depth')!.severity).toBe('medium');
    expect(ci10.find((f) => f.key_path === 'jobs.bad-str.steps[0].with.fetch-depth')!.severity).toBe('medium');
    const consumer = ci10.find((f) => f.key_path === 'jobs.blob-consumer.steps[0].with.fetch-depth')!;
    expect(consumer.severity).toBe('info');
    expect(consumer.recommendation).toContain('fetch-depth: 1');
    expect(consumer.recommendation).not.toContain('add filter: blob:none');
    const checkIds = report.checks.map((c) => c.id);
    expect(checkIds).toContain('CI-10');
    expect(checkIds).toContain('CI-11');
    expect(checkIds).toContain('CI-12');
    expect(checkIds).toContain('CI-14');
    expect(checkIds).not.toContain('CI-13');
  });

  test('real git partial-clone (--filter=blob:none) fails offline diff under GIT_NO_LAZY_FETCH=1 whereas shallow single-ref base fetch passes BOTH CI-10 and offline diff', () => {
    const root = makeDir('ci-speed-git-blob-');
    const remote = path.join(root, 'remote.git');
    const seed = path.join(root, 'seed');
    fs.mkdirSync(remote);
    fs.mkdirSync(seed);
    expect(gitRun(remote, ['init', '--bare', '-b', 'main']).status).toBe(0);
    expect(gitRun(remote, ['config', 'uploadpack.allowFilter', 'true']).status).toBe(0);

    expect(gitRun(seed, ['init', '-b', 'main']).status).toBe(0);
    expect(gitRun(seed, ['config', 'user.email', 'test@example.com']).status).toBe(0);
    expect(gitRun(seed, ['config', 'user.name', 'Test']).status).toBe(0);
    writeFiles(seed, {
      '.github/workflows/ci.yml': [
        'name: CI',
        'on: pull_request',
        'jobs:',
        '  test:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '        with:',
        '          fetch-depth: 1',
        '      - run: echo ok',
      ].join('\n'),
    });
    expect(gitRun(seed, ['add', '.']).status).toBe(0);
    expect(gitRun(seed, ['commit', '-m', 'base']).status).toBe(0);
    expect(gitRun(seed, ['remote', 'add', 'origin', remote]).status).toBe(0);
    expect(gitRun(seed, ['push', '-u', 'origin', 'main']).status).toBe(0);

    expect(gitRun(seed, ['checkout', '-b', 'feat']).status).toBe(0);
    writeFiles(seed, {
      '.github/workflows/ci.yml': [
        'name: CI',
        'on: pull_request',
        'jobs:',
        '  test:',
        '    runs-on: ubuntu-24.04',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '        with:',
        '          fetch-depth: 1',
        '      - run: echo ok',
      ].join('\n'),
    });
    expect(gitRun(seed, ['add', '.']).status).toBe(0);
    expect(gitRun(seed, ['commit', '-m', 'feat']).status).toBe(0);
    expect(gitRun(seed, ['push', '-u', 'origin', 'feat']).status).toBe(0);

    const partialDir = path.join(root, 'partial');
    expect(gitRun(root, ['clone', '--filter=blob:none', '--branch', 'feat', pathToFileURL(remote).href, partialDir]).status).toBe(0);
    const lazyRes = gitRun(partialDir, ['show', 'origin/main:.github/workflows/ci.yml'], { GIT_NO_LAZY_FETCH: '1' });
    expect(lazyRes.status).not.toBe(0);

    const shallowDir = path.join(root, 'shallow');
    expect(gitRun(root, ['clone', '--depth=1', '--branch', 'feat', pathToFileURL(remote).href, shallowDir]).status).toBe(0);
    expect(
      gitRun(shallowDir, ['fetch', '--no-tags', '--depth=1', 'origin', 'refs/heads/main:refs/remotes/origin/main']).status,
    ).toBe(0);
    const okLazy = gitRun(shallowDir, ['show', 'origin/main:.github/workflows/ci.yml'], { GIT_NO_LAZY_FETCH: '1' });
    expect(okLazy.status).toBe(0);
    const prevLazy = process.env.GIT_NO_LAZY_FETCH;
    process.env.GIT_NO_LAZY_FETCH = '1';
    try {
      const diffRes = runDiffAudit({ repoRoot: shallowDir, baseRef: 'origin/main', todayIsoDate: '2026-12-08' });
      expect(diffRes.report.findings.some((f) => f.id === 'CI-11')).toBe(true);
      expect(diffRes.report.findings.some((f) => f.id === 'CI-10')).toBe(false);
    } finally {
      if (prevLazy === undefined) delete process.env.GIT_NO_LAZY_FETCH;
      else process.env.GIT_NO_LAZY_FETCH = prevLazy;
    }

    const tplDir = makeDir('ci-speed-tpl-');
    const tplBody = fs.readFileSync(path.join(ROOT, 'ci-audit/templates/ci-audit-pr.yml'), 'utf8');
    writeFiles(tplDir, { '.github/workflows/ci-audit-pr.yml': tplBody });
    const tplStatic = runStaticAudit({ repoRoot: tplDir, todayIsoDate: '2026-12-08' });
    expect(tplStatic.report.findings).toEqual([]);
  });

  test('CI-11 applies Decision B1 severities, rejects 0/empty/negative, and accepts positive, expressions, and reusable uses', () => {
    const dir = makeDir('ci-speed-ci11-');
    writeFiles(dir, {
      '.github/workflows/ci.yml': [
        'name: CI',
        'on: push',
        'jobs:',
        '  paid-missing:',
        '    runs-on: macos-15',
        '    steps: [{ run: echo hi }]',
        '  ubi-missing:',
        '    runs-on: ubicloud-standard-4',
        '    steps: [{ run: echo hi }]',
        '  free-missing:',
        '    runs-on: ubuntu-24.04',
        '    steps: [{ run: echo hi }]',
        '  zero-timeout:',
        '    runs-on: ubuntu-latest',
        '    timeout-minutes: 0',
        '    steps: [{ run: echo hi }]',
        '  empty-timeout:',
        '    runs-on: ubuntu-latest',
        '    timeout-minutes: ""',
        '    steps: [{ run: echo hi }]',
        '  expr-timeout:',
        '    runs-on: macos-15',
        '    timeout-minutes: ${{ inputs.timeout }}',
        '    steps: [{ run: echo hi }]',
        '  reusable-call:',
        '    uses: ./.github/workflows/other.yml',
      ].join('\n'),
    });

    const { report } = runStaticAudit({ repoRoot: dir, todayIsoDate: '2026-12-08' });
    const ci11 = report.findings.filter((f) => f.id === 'CI-11');
    const byKey = new Map(ci11.map((f) => [f.key_path, f]));
    expect(byKey.get('jobs.paid-missing.timeout-minutes')?.severity).toBe('high');
    expect(byKey.get('jobs.ubi-missing.timeout-minutes')?.severity).toBe('high');
    expect(byKey.get('jobs.free-missing.timeout-minutes')?.severity).toBe('medium');
    expect(byKey.get('jobs.zero-timeout.timeout-minutes')?.severity).toBe('medium');
    expect(byKey.get('jobs.empty-timeout.timeout-minutes')?.severity).toBe('medium');
    expect(byKey.has('jobs.expr-timeout.timeout-minutes')).toBe(false);
    expect(byKey.has('jobs.reusable-call.timeout-minutes')).toBe(false);
  });

  test('CI-12 flags serialized lint-after-build, honors outputs/result/toJSON/download-artifact, and omits quantified savings', () => {
    const dir = makeDir('ci-speed-ci12-');
    writeFiles(dir, {
      '.github/workflows/pr.yml': [
        'name: PR',
        'on: pull_request',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    steps: [{ run: npm run build }]',
        '  lint-bad:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    needs: [build]',
        '    steps: [{ run: npx eslint . }]',
        '  lint-outputs:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    needs: [build]',
        '    env:',
        '      ART: ${{ needs.build.outputs.tag }}',
        '    steps: [{ run: npx eslint . }]',
        '  lint-result:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    needs: [build]',
        "    if: ${{ needs.build.result == 'success' }}",
        '    steps: [{ run: npx eslint . }]',
        '  lint-tojson:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    needs: [build]',
        '    steps:',
        "      - run: echo '${{ toJSON(needs) }}' && npx eslint .",
        '  lint-artifact:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    needs: [build]',
        '    steps:',
        '      - uses: actions/download-artifact@v4',
        '      - run: npx eslint .',
        '  test-after-build:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    needs: [build]',
        '    steps: [{ run: npm test }]',
      ].join('\n'),
    });

    const { report } = runStaticAudit({ repoRoot: dir, todayIsoDate: '2026-12-08' });
    const ci12 = report.findings.filter((f) => f.id === 'CI-12');
    expect(ci12.map((f) => f.key_path)).toEqual(['jobs.lint-bad.needs']);
    expect(ci12[0]!.severity).toBe('medium');
    expect('savings_wall_s' in ci12[0]!).toBe(false);
    expect(ci12[0]!.recommendation).toContain('skip');
  });

  test('CI-14 static flags uncached npm/pip/cargo, exempts bun/uv/RUNNER_TEMP/global installs, and CI-04 extends to standard PR runners', () => {
    const dir = makeDir('ci-speed-ci14-ci04-');
    writeFiles(dir, {
      '.github/workflows/pr.yml': [
        'name: PR',
        'on: pull_request',
        'jobs:',
        '  uncached-npm:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    steps:',
        '      - uses: actions/setup-node@v4',
        '      - run: npm ci',
        '  cached-npm:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    steps:',
        '      - uses: actions/setup-node@v4',
        '        with:',
        '          cache: npm',
        '      - run: npm ci',
        '  fast-bun:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    steps:',
        '      - run: bun install --frozen-lockfile',
        '  fast-uv:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    steps:',
        '      - run: uv sync',
        '  runner-temp-bootstrap:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    steps:',
        '      - run: cd "$RUNNER_TEMP/tool" && npm install',
        '  global-tool:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    steps:',
        '      - run: npm install -g typescript',
        '  std-pr-sleep:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    steps:',
        '      - run: sleep 90',
        '  paid-sleep:',
        '    runs-on: ubicloud-standard-16',
        '    timeout-minutes: 10',
        '    steps:',
        '      - run: sleep 90',
        '  short-sleep:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    steps:',
        '      - run: sleep 10',
      ].join('\n'),
    });

    const { report } = runStaticAudit({ repoRoot: dir, todayIsoDate: '2026-12-08' });
    const ci14 = report.findings.filter((f) => f.id === 'CI-14');
    expect(ci14.map((f) => f.key_path)).toEqual(['jobs.uncached-npm.steps[1].run']);
    expect(ci14[0]!.severity).toBe('medium');

    const ci04 = report.findings.filter((f) => f.id === 'CI-04');
    const ci04ByJob = new Map(ci04.map((f) => [f.key_path, f]));
    expect(ci04ByJob.get('jobs.std-pr-sleep.steps[0].run')?.severity).toBe('medium');
    expect(ci04ByJob.get('jobs.paid-sleep.steps[0].run')?.severity).toBe('high');
    expect(ci04ByJob.has('jobs.short-sleep.steps[0].run')).toBe(false);
  });
});

describe('Suite B: Two-phase head_sha collector, pagination cap, workflow routing & rate-limit preflight', () => {
  test('two-phase collector concentrates job fetches on slow PR workflows and --workflow routes to workflow endpoint', async () => {
    const dir = makeDir('ci-speed-twophase-');
    writeFiles(dir, {
      '.github/workflows/heavy.yml': [
        'name: Heavy Tests',
        'on: pull_request',
        'jobs:',
        '  unit:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    steps: [{ run: echo test }]',
      ].join('\n'),
      '.github/workflows/trivial1.yml': 'name: Trivial 1\non: pull_request\njobs:\n  ok: { runs-on: ubuntu-24.04, timeout-minutes: 5, steps: [{ run: echo 1 }] }\n',
      '.github/workflows/trivial2.yml': 'name: Trivial 2\non: pull_request\njobs:\n  ok: { runs-on: ubuntu-24.04, timeout-minutes: 5, steps: [{ run: echo 2 }] }\n',
      '.github/workflows/trivial3.yml': 'name: Trivial 3\non: pull_request\njobs:\n  ok: { runs-on: ubuntu-24.04, timeout-minutes: 5, steps: [{ run: echo 3 }] }\n',
      '.github/workflows/trivial4.yml': 'name: Trivial 4\non: pull_request\njobs:\n  ok: { runs-on: ubuntu-24.04, timeout-minutes: 5, steps: [{ run: echo 4 }] }\n',
    });

    const nowMs = Date.parse('2026-12-08T12:00:00Z');
    const calls: string[] = [];
    const wfRuns: Array<{ id: number; wfId: number; path: string; name: string; sha: string; elapsed: number }> = [];
    let nextId = 100;
    for (let i = 0; i < 6; i++) {
      const sha = 'sha' + i;
      wfRuns.push({ id: nextId++, wfId: 1, path: '.github/workflows/heavy.yml', name: 'Heavy Tests', sha, elapsed: 240 });
      wfRuns.push({ id: nextId++, wfId: 2, path: '.github/workflows/trivial1.yml', name: 'Trivial 1', sha, elapsed: 10 });
      wfRuns.push({ id: nextId++, wfId: 3, path: '.github/workflows/trivial2.yml', name: 'Trivial 2', sha, elapsed: 8 });
      wfRuns.push({ id: nextId++, wfId: 4, path: '.github/workflows/trivial3.yml', name: 'Trivial 3', sha, elapsed: 5 });
      wfRuns.push({ id: nextId++, wfId: 5, path: '.github/workflows/trivial4.yml', name: 'Trivial 4', sha, elapsed: 2 });
    }

    const transport: HistoryTransport = {
      getRateLimitSnapshot: () => ({ remaining: 4900, resetAtMs: nowMs + 3600_000 }),
      async getJson(apiPath: string): Promise<TransportResponse> {
        calls.push(apiPath);
        if (apiPath === 'repos/acme/app') return { status: 200, headers: {}, data: { private: false, visibility: 'public', default_branch: 'main' } };
        if (apiPath.startsWith('repos/acme/app/actions/workflows?')) {
          return {
            status: 200,
            headers: {},
            data: {
              total_count: 5,
              workflows: [
                { id: 1, name: 'Heavy Tests', path: '.github/workflows/heavy.yml', state: 'active' },
                { id: 2, name: 'Trivial 1', path: '.github/workflows/trivial1.yml', state: 'active' },
                { id: 3, name: 'Trivial 2', path: '.github/workflows/trivial2.yml', state: 'active' },
                { id: 4, name: 'Trivial 3', path: '.github/workflows/trivial3.yml', state: 'active' },
                { id: 5, name: 'Trivial 4', path: '.github/workflows/trivial4.yml', state: 'active' },
              ],
            },
          };
        }
        if (apiPath.startsWith('repos/acme/app/actions/runs?')) {
          return {
            status: 200,
            headers: {},
            data: {
              total_count: wfRuns.length,
              workflow_runs: wfRuns.map((r, idx) => ({
                id: r.id, workflow_id: r.wfId, path: r.path, name: r.name, head_sha: r.sha, head_branch: 'feat',
                event: 'pull_request', status: 'completed', conclusion: 'success', run_attempt: 1,
                created_at: isoAt(nowMs - (idx + 1) * 3600_000, 0),
                run_started_at: isoAt(nowMs - (idx + 1) * 3600_000, 0),
                updated_at: isoAt(nowMs - (idx + 1) * 3600_000, r.elapsed),
              })),
            },
          };
        }
        const mWf = apiPath.match(/^repos\/acme\/app\/actions\/workflows\/(\d+)\/runs\?/);
        if (mWf) {
          const id = Number(mWf[1]);
          const subset = wfRuns.filter((r) => r.wfId === id);
          return {
            status: 200,
            headers: {},
            data: {
              total_count: subset.length,
              workflow_runs: subset.map((r, idx) => ({
                id: r.id, workflow_id: r.wfId, path: r.path, name: r.name, head_sha: r.sha, head_branch: 'feat',
                event: 'pull_request', status: 'completed', conclusion: 'success', run_attempt: 1,
                created_at: isoAt(nowMs - (idx + 1) * 3600_000, 0),
                run_started_at: isoAt(nowMs - (idx + 1) * 3600_000, 0),
                updated_at: isoAt(nowMs - (idx + 1) * 3600_000, r.elapsed),
              })),
            },
          };
        }
        const mJobs = apiPath.match(/^repos\/acme\/app\/actions\/runs\/(\d+)\/attempts\/1\/jobs\?/);
        if (mJobs) {
          const runId = Number(mJobs[1]);
          const r = wfRuns.find((x) => x.id === runId)!;
          const b = nowMs - 7200_000;
          return {
            status: 200,
            headers: {},
            data: {
              jobs: [{
                id: runId * 10, name: r.wfId === 1 ? 'unit' : 'ok', status: 'completed', conclusion: 'success',
                created_at: isoAt(b, 0), started_at: isoAt(b, 2), completed_at: isoAt(b, 2 + r.elapsed),
                labels: ['ubuntu-24.04'],
                steps: [
                  { number: 1, name: 'Set up job', conclusion: 'success', started_at: isoAt(b, 2), completed_at: isoAt(b, 5) },
                  { number: 2, name: 'Run tests', conclusion: 'success', started_at: isoAt(b, 5), completed_at: isoAt(b, 2 + r.elapsed) },
                ],
              }],
            },
          };
        }
        return { status: 404, headers: {}, data: { message: 'Not Found' } };
      },
    };

    let outAll = '';
    const cAll = await ciAuditMain(
      ['speed', '--root', dir, '--repo', 'acme/app', '--runs', '18', '--no-cache', '--json'],
      { stdout: (s) => { outAll += s; }, stderr: () => {}, cwd: () => dir, transport, nowMs: () => nowMs },
    );
    expect(cAll).toBe(0);
    const repAll = JSON.parse(outAll) as AuditReport;
    expect(repAll.speed?.status).toBe('ok');
    expect(repAll.speed?.long_pole_job).toBe('unit');
    expect(repAll.speed?.workflows_profiled).toContain('.github/workflows/heavy.yml');
    expect(repAll.speed?.workflows_profiled).not.toContain('.github/workflows/trivial4.yml');
    expect(repAll.speed?.api_calls?.jobs).toBe(18);

    calls.length = 0;
    let outOne = '';
    const cOne = await ciAuditMain(
      ['speed', '--root', dir, '--repo', 'acme/app', '--workflow', 'Heavy Tests', '--no-cache', '--json'],
      { stdout: (s) => { outOne += s; }, stderr: () => {}, cwd: () => dir, transport, nowMs: () => nowMs },
    );
    expect(cOne).toBe(0);
    expect(calls.some((c) => c.startsWith('repos/acme/app/actions/workflows/1/runs?'))).toBe(true);
    expect(calls.some((c) => c.startsWith('repos/acme/app/actions/runs?'))).toBe(false);
    const repOne = JSON.parse(outOne) as AuditReport;
    expect(repOne.speed?.runs_analyzed).toBe(6);
  });

  test('10-page cap backward slicing never requests page > 10 and deduplicates by run.id', async () => {
    const dir = makeDir('ci-speed-10page-');
    writeFiles(dir, {
      '.github/workflows/ci.yml': 'name: CI\non: pull_request\njobs:\n  j: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo 1 }] }\n',
    });
    const nowMs = Date.parse('2026-12-08T12:00:00Z');
    const listUrls: string[] = [];
    let globalId = 10_000;
    const transport: HistoryTransport = {
      getRateLimitSnapshot: () => ({ remaining: 4900, resetAtMs: nowMs + 3600_000 }),
      async getJson(apiPath: string): Promise<TransportResponse> {
        if (apiPath === 'repos/acme/app') return { status: 200, headers: {}, data: { private: false, visibility: 'public' } };
        if (apiPath.startsWith('repos/acme/app/actions/workflows?')) {
          return { status: 200, headers: {}, data: { total_count: 1, workflows: [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }] } };
        }
        if (apiPath.startsWith('repos/acme/app/actions/workflows/1/runs?')) {
          listUrls.push(apiPath);
          const u = new URL('https://api.github.com/' + apiPath);
          const page = Number(u.searchParams.get('page') ?? '1');
          const created = u.searchParams.get('created') ?? '';
          const isSecondSlice = created.includes('2026-12-07');
          const count = isSecondSlice ? 10 : 100;
          const base = isSecondSlice ? Date.parse('2026-12-06T12:00:00Z') : Date.parse('2026-12-08T00:00:00Z');
          const runs = Array.from({ length: count }, (_, i) => {
            const id = isSecondSlice ? (i === 0 ? 10_001 : globalId++) : globalId++;
            const t = base - (page * 100 + i) * 60_000;
            return {
              id, workflow_id: 1, path: '.github/workflows/ci.yml', name: 'CI', head_sha: 'sha-' + id, head_branch: 'main',
              event: 'pull_request', status: 'completed', conclusion: 'success', run_attempt: 1,
              created_at: new Date(t).toISOString(), run_started_at: new Date(t).toISOString(), updated_at: new Date(t + 30_000).toISOString(),
            };
          });
          return { status: 200, headers: {}, data: { total_count: 1050, workflow_runs: runs } };
        }
        if (apiPath.includes('/jobs?')) {
          return {
            status: 200, headers: {}, data: {
              jobs: [{ id: 1, name: 'j', status: 'completed', conclusion: 'success', created_at: isoAt(nowMs, 0), started_at: isoAt(nowMs, 1), completed_at: isoAt(nowMs, 20), labels: ['ubuntu-24.04'], steps: [] }],
            },
          };
        }
        return { status: 404, headers: {}, data: {} };
      },
    };

    let out = '';
    const c = await ciAuditMain(
      ['speed', '--root', dir, '--repo', 'acme/app', '--workflow', 'ci.yml', '--runs', '1050', '--max-list-calls', '12', '--max-job-calls', '5', '--allow-partial', '--no-cache', '--json'],
      { stdout: (s) => { out += s; }, stderr: () => {}, cwd: () => dir, transport, nowMs: () => nowMs },
    );
    expect(c).toBe(0);
    expect(listUrls.every((u) => !u.includes('page=11'))).toBe(true);
    expect(listUrls.filter((u) => u.includes('page=1&') || u.endsWith('page=1')).length).toBeGreaterThanOrEqual(2);
    expect(out).toContain('"speed"');
  });

  test('malformed 2xx page-2 job response fails with exit 3, refuses to poison v2 cache, and succeeds on clean retry', async () => {
    const dir = makeDir('ci-speed-page2-poison-');
    const stateRoot = path.join(dir, 'state');
    writeFiles(dir, {
      '.github/workflows/ci.yml': 'name: CI\non: pull_request\njobs:\n  j: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo 1 }] }\n',
    });
    const prevState = process.env.GSTACK_STATE_ROOT;
    process.env.GSTACK_STATE_ROOT = stateRoot;
    try {
      const nowMs = Date.parse('2026-12-08T12:00:00Z');
      let poisonPage2 = true;
      const transport: HistoryTransport = {
        getRateLimitSnapshot: () => ({ remaining: 4900, resetAtMs: nowMs + 3600_000 }),
        async getJson(apiPath: string): Promise<TransportResponse> {
          if (apiPath === 'repos/acme/app') return { status: 200, headers: {}, data: { private: false, visibility: 'public' } };
          if (apiPath.startsWith('repos/acme/app/actions/workflows?')) {
            return { status: 200, headers: {}, data: { total_count: 1, workflows: [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }] } };
          }
          if (apiPath.startsWith('repos/acme/app/actions/workflows/1/runs?')) {
            return {
              status: 200, headers: {}, data: {
                total_count: 1,
                workflow_runs: [{
                  id: 777, workflow_id: 1, path: '.github/workflows/ci.yml', name: 'CI', head_sha: 'abc',
                  head_branch: 'feat', event: 'pull_request', status: 'completed', conclusion: 'success',
                  run_attempt: 1, created_at: isoAt(nowMs - 3600_000, 0), run_started_at: isoAt(nowMs - 3600_000, 0), updated_at: isoAt(nowMs - 3600_000, 30),
                }],
              },
            };
          }
          if (apiPath.includes('/runs/777/attempts/1/jobs?') && apiPath.includes('&page=1')) {
            const jobs = Array.from({ length: 100 }, (_, i) => ({
              id: 1000 + i, name: 'j-' + i, status: 'completed', conclusion: 'success',
              created_at: isoAt(nowMs, 0), started_at: isoAt(nowMs, 1), completed_at: isoAt(nowMs, 10), labels: ['ubuntu-24.04'], steps: [],
            }));
            return { status: 200, headers: {}, data: { jobs } };
          }
          if (apiPath.includes('/runs/777/attempts/1/jobs?') && apiPath.includes('&page=2')) {
            if (poisonPage2) return { status: 200, headers: {}, data: { unexpected: 'corrupted-proxy-json' } };
            return {
              status: 200, headers: {}, data: {
                jobs: [{ id: 2000, name: 'j-last', status: 'completed', conclusion: 'success', created_at: isoAt(nowMs, 0), started_at: isoAt(nowMs, 1), completed_at: isoAt(nowMs, 15), labels: ['ubuntu-24.04'], steps: [] }],
              },
            };
          }
          return { status: 404, headers: {}, data: {} };
        },
      };

      let err1 = '';
      const c1 = await ciAuditMain(
        ['speed', '--root', dir, '--repo', 'acme/app', '--workflow', 'ci.yml', '--json'],
        { stdout: () => {}, stderr: (s) => { err1 += s; }, cwd: () => dir, transport, nowMs: () => nowMs },
      );
      expect(c1).toBe(3);
      expect(err1).toContain('CI_AUDIT_GH_API_ERROR');
      const cache = new HistoryDiskCache({ repoRoot: dir });
      expect(cache.has('acme/app', jobAttemptCacheKey(777, 1), nowMs)).toBe(false);

      poisonPage2 = false;
      let out2 = '';
      const c2 = await ciAuditMain(
        ['speed', '--root', dir, '--repo', 'acme/app', '--workflow', 'ci.yml', '--json'],
        { stdout: (s) => { out2 += s; }, stderr: () => {}, cwd: () => dir, transport, nowMs: () => nowMs },
      );
      expect(c2).toBe(0);
      expect(cache.has('acme/app', jobAttemptCacheKey(777, 1), nowMs)).toBe(true);
      const cached = cache.get<HistoryJob[]>('acme/app', jobAttemptCacheKey(777, 1), nowMs);
      expect(cached?.length).toBe(101);
      expect(JSON.parse(out2).speed.runs_analyzed).toBe(1);
    } finally {
      if (prevState === undefined) delete process.env.GSTACK_STATE_ROOT;
      else process.env.GSTACK_STATE_ROOT = prevState;
    }
  });

  test('preflight rate-limit low aborts with exit 3 and actionable speed recovery guidance (never broken lower --max-job-calls)', async () => {
    const dir = makeDir('ci-speed-rl-');
    writeFiles(dir, {
      '.github/workflows/ci.yml': 'name: CI\non: pull_request\njobs:\n  j: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo 1 }] }\n',
    });
    const nowMs = Date.parse('2026-12-08T12:00:00Z');
    const transport: HistoryTransport = {
      getRateLimitSnapshot: () => ({ remaining: 4, resetAtMs: nowMs + 1800_000 }),
      async getJson(apiPath: string): Promise<TransportResponse> {
        if (apiPath === 'repos/acme/app') return { status: 200, headers: {}, data: { private: false, visibility: 'public' } };
        if (apiPath.startsWith('repos/acme/app/actions/workflows?')) {
          return { status: 200, headers: {}, data: { total_count: 1, workflows: [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }] } };
        }
        if (apiPath.startsWith('repos/acme/app/actions/workflows/1/runs?')) {
          const runs = Array.from({ length: 10 }, (_, i) => ({
            id: 500 + i, workflow_id: 1, path: '.github/workflows/ci.yml', name: 'CI', head_sha: 's' + i,
            head_branch: 'feat', event: 'pull_request', status: 'completed', conclusion: 'success', run_attempt: 1,
            created_at: isoAt(nowMs - (i + 1) * 3600_000, 0), run_started_at: isoAt(nowMs - (i + 1) * 3600_000, 0), updated_at: isoAt(nowMs - (i + 1) * 3600_000, 30),
          }));
          return { status: 200, headers: {}, data: { total_count: 10, workflow_runs: runs } };
        }
        return { status: 500, headers: {}, data: {} };
      },
    };

    let err = '';
    const c = await ciAuditMain(
      ['speed', '--root', dir, '--repo', 'acme/app', '--workflow', 'ci.yml', '--no-cache', '--json'],
      { stdout: () => {}, stderr: (s) => { err += s; }, cwd: () => dir, transport, nowMs: () => nowMs },
    );
    expect(c).toBe(3);
    expect(err).toContain('CI_AUDIT_RATE_LIMIT_LOW');
    expect(err).toContain('--runs 50');
    expect(err).not.toContain('lower --max-job-calls');
  });
});

describe('Suite C: Measured critical path, step invariants, reruns, shards, CI-14 runtime & captured-replay acceptance', () => {
  test('120s/119s parallel pair puts only the slower branch on the measured critical path, keeps the shared serial predecessor on it, and excludes the non-blocking learning job from the verified gate', () => {
    const wfYaml = [
      'name: Free Tests',
      'on: pull_request',
      'jobs:',
      '  setup-plan:',
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 10',
      '    steps: [{ run: echo plan }]',
      '  branch-a:',
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 10',
      '    needs: [setup-plan]',
      '    steps: [{ run: echo test a }]',
      '  branch-b:',
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 10',
      '    needs: [setup-plan]',
      '    steps: [{ run: echo test b }]',
      '  all-green:',
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 5',
      '    needs: [branch-a, branch-b]',
      '    steps: [{ run: echo gate }]',
      '  trunk-dynamic-ci:',
      '    name: Trunk Dynamic CI (learning only)',
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 10',
      '    steps: [{ run: echo learning }]',
    ].join('\n');
    const { repoRoot: verRoot, headShas: verHeads } = commitWorkflowRepo('.github/workflows/free-tests.yml', wfYaml);
    const wf = parseWorkflowYaml('.github/workflows/free-tests.yml', wfYaml);

    const baseMs = Date.parse('2026-12-08T10:00:00Z');
    const runs: HistoryRun[] = [];
    const jobsByAttempt = new Map<string, HistoryJob[]>();
    for (let i = 0; i < 6; i++) {
      const b = baseMs - i * 3600_000;
      const runId = 100 + i;
      runs.push(makeRun({ id: runId, workflowPath: wf.file, name: 'Free Tests', headSha: verHeads[i]!, baseMs: b, elapsedS: 400 }));
      jobsByAttempt.set(runId + ':1', [
        makeJob({ id: runId * 10 + 1, runId, name: 'setup-plan', baseMs: b, startOffsetS: 0, endOffsetS: 60 }),
        makeJob({ id: runId * 10 + 2, runId, name: 'branch-a', baseMs: b, startOffsetS: 60, endOffsetS: 180 }),
        makeJob({ id: runId * 10 + 3, runId, name: 'branch-b', baseMs: b, startOffsetS: 60, endOffsetS: 179 }),
        makeJob({ id: runId * 10 + 4, runId, name: 'all-green', baseMs: b, startOffsetS: 180, endOffsetS: 185 }),
        makeJob({ id: runId * 10 + 5, runId, name: 'Trunk Dynamic CI (learning only)', baseMs: b, startOffsetS: 0, endOffsetS: 400 }),
      ]);
    }

    const res = analyzeRepoSpeed({
      repo: 'acme/app',
      repoRoot: verRoot,
      visibility: 'public',
      windowStart: isoAt(baseMs - 86_400_000, 0),
      windowEnd: isoAt(baseMs, 0),
      samplingBasis: 'focused_pr',
      workflows: [wf],
      phase1Runs: runs,
      selectedRuns: runs,
      jobsByRunAttempt: jobsByAttempt,
      thresholds: DEFAULT_THRESHOLDS,
    });

    expect(res.speed.gate_basis).toBe('verified_terminal_gate');
    expect(res.speed.wall_p50_s).toBe(185);
    const byJob = new Map(res.speed.bottlenecks.map((b) => [b.job, b]));
    // The serial predecessor and the slower branch are on every run's critical path; the 119s branch and the 400s learning job never are.
    expect(byJob.get('setup-plan')?.critical_path_share_pct).toBe(100);
    expect(byJob.get('branch-a')?.critical_path_share_pct).toBe(100);
    expect(byJob.get('branch-b')?.critical_path_share_pct).toBe(0);
    expect(byJob.get('trunk-dynamic-ci')?.critical_path_share_pct).toBe(0);
    expect(byJob.get('trunk-dynamic-ci')?.on_critical_path).toBe(false);
    // Ranking follows the measured critical path, then active time: never the 400s job that gates nothing.
    expect(res.speed.bottlenecks[0]?.job).toBe('branch-a');
    // v1 publishes measurements only: no "seconds saved" estimate on any bottleneck or finding.
    for (const b of res.speed.bottlenecks) {
      for (const key of ['job_local_saved_p50_s', 'estimated_saved_p50_s', 'critical_path_saved_p50_s', 'estimated_delta_runner_min', 'estimated_delta_usd']) {
        expect(key in b).toBe(false);
      }
    }
    expect(res.findings.some((f) => 'savings_wall_s' in f)).toBe(false);
  });

  test('captured-replay acceptance check: critical-path ranker beats naive longest-job-only, and measured wall time follows the gating path', () => {
    const wfYaml = [
      'name: Gate',
      'on: pull_request',
      'jobs:',
      '  compile:',
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 10',
      '    steps: [{ run: echo compile }]',
      '  suite-a:',
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 10',
      '    needs: [compile]',
      '    steps: [{ run: echo a }]',
      '  suite-b:',
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 10',
      '    needs: [compile]',
      '    steps: [{ run: echo b }]',
      '  merge-gate:',
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 5',
      '    needs: [suite-a, suite-b]',
      '    steps: [{ run: echo gate }]',
      '  nightly-telemetry:',
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 15',
      '    steps: [{ run: echo telemetry }]',
    ].join('\n');
    const { repoRoot: gateRoot, headShas: gateHeads } = commitWorkflowRepo('.github/workflows/gate.yml', wfYaml);
    const wf = parseWorkflowYaml('.github/workflows/gate.yml', wfYaml);

    const runScenario = (opts: { compileS: number; suiteAS: number; suiteBS: number; offPathS: number }) => {
      const baseMs = Date.parse('2026-12-08T10:00:00Z');
      const runs: HistoryRun[] = [];
      const jobsByAttempt = new Map<string, HistoryJob[]>();
      for (let i = 0; i < 6; i++) {
        const b = baseMs - i * 3600_000;
        const id = 10 + i;
        const endGate = opts.compileS + Math.max(opts.suiteAS, opts.suiteBS) + 5;
        runs.push(makeRun({ id, workflowPath: wf.file, headSha: gateHeads[i]!, baseMs: b, elapsedS: Math.max(endGate, opts.offPathS) }));
        jobsByAttempt.set(id + ':1', [
          makeJob({ id: id * 10 + 1, runId: id, name: 'compile', baseMs: b, startOffsetS: 0, endOffsetS: opts.compileS }),
          makeJob({ id: id * 10 + 2, runId: id, name: 'suite-a', baseMs: b, startOffsetS: opts.compileS, endOffsetS: opts.compileS + opts.suiteAS }),
          makeJob({ id: id * 10 + 3, runId: id, name: 'suite-b', baseMs: b, startOffsetS: opts.compileS, endOffsetS: opts.compileS + opts.suiteBS }),
          makeJob({ id: id * 10 + 4, runId: id, name: 'merge-gate', baseMs: b, startOffsetS: opts.compileS + Math.max(opts.suiteAS, opts.suiteBS), endOffsetS: endGate }),
          makeJob({ id: id * 10 + 5, runId: id, name: 'nightly-telemetry', baseMs: b, startOffsetS: 0, endOffsetS: opts.offPathS }),
        ]);
      }
      return analyzeRepoSpeed({
        repo: 'acme/app',
        repoRoot: gateRoot,
        visibility: 'public',
        windowStart: isoAt(baseMs - 86_400_000, 0),
        windowEnd: isoAt(baseMs, 0),
        samplingBasis: 'focused_pr',
        workflows: [wf],
        phase1Runs: runs,
        selectedRuns: runs,
        jobsByRunAttempt: jobsByAttempt,
        thresholds: DEFAULT_THRESHOLDS,
      });
    };

    const before = runScenario({ compileS: 80, suiteAS: 100, suiteBS: 98, offPathS: 260 });
    const afterNaive = runScenario({ compileS: 80, suiteAS: 100, suiteBS: 98, offPathS: 130 });
    expect(before.speed.wall_p50_s! - afterNaive.speed.wall_p50_s!).toBe(0);

    // The longest job (260s) gates nothing: it never ranks first and is never on the critical path.
    const byJob = new Map(before.speed.bottlenecks.map((b) => [b.job, b]));
    expect(before.speed.bottlenecks[0]!.on_critical_path).toBe(true);
    expect(before.speed.bottlenecks[0]!.job).toBe('suite-a');
    expect(byJob.get('compile')?.critical_path_share_pct).toBe(100);
    expect(byJob.get('nightly-telemetry')?.on_critical_path).toBe(false);
    // Replaying with a faster critical-path job moves the measured wall time by exactly that much.
    const afterRanked = runScenario({ compileS: 80 - 24, suiteAS: 100, suiteBS: 98, offPathS: 260 });
    expect(before.speed.wall_p50_s! - afterRanked.speed.wall_p50_s!).toBe(24);
  });

  test('attempt-2 rerun carry-over timestamps are isolated and rerun metrics reported separately from attempt-1 wall clock', () => {
    const wf = parseWorkflowYaml('.github/workflows/ci.yml', 'name: CI\non: pull_request\njobs:\n  j: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo 1 }] }\n');
    const baseMs = Date.parse('2026-12-08T10:00:00Z');
    const runs: HistoryRun[] = [];
    const jobsByAttempt = new Map<string, HistoryJob[]>();
    for (let i = 0; i < 5; i++) {
      const b = baseMs - i * 3600_000;
      const id = 200 + i;
      runs.push(makeRun({ id, workflowPath: wf.file, headSha: 'clean' + i, baseMs: b, elapsedS: 60 }));
      jobsByAttempt.set(id + ':1', [makeJob({ id: id * 10, runId: id, name: 'j', baseMs: b, startOffsetS: 0, endOffsetS: 60 })]);
    }
    const rerunBase = baseMs - 6 * 3600_000;
    const rerunRun = makeRun({ id: 299, workflowPath: wf.file, headSha: 'rerun-sha', baseMs: rerunBase, elapsedS: 7260, runAttempt: 2 });
    rerunRun.run_started_at = isoAt(rerunBase, 7200);
    runs.push(rerunRun);
    jobsByAttempt.set('299:1', [
      makeJob({ id: 2991, runId: 299, attempt: 1, name: 'j', conclusion: 'failure', baseMs: rerunBase, startOffsetS: 0, endOffsetS: 50 }),
    ]);

    const res = analyzeRepoSpeed({
      repo: 'acme/app',
      repoRoot: '',
      visibility: 'public',
      windowStart: isoAt(baseMs - 86_400_000, 0),
      windowEnd: isoAt(baseMs, 0),
      samplingBasis: 'focused_pr',
      workflows: [wf],
      phase1Runs: runs,
      selectedRuns: runs,
      jobsByRunAttempt: jobsByAttempt,
      thresholds: DEFAULT_THRESHOLDS,
    });

    expect(res.speed.runs_analyzed).toBe(5);
    expect(res.speed.runs_excluded_failed).toBe(1);
    expect(res.speed.wall_p50_s).toBe(60);
    expect(res.speed.rerun_rate_pct).toBeCloseTo(16.7, 1);
    expect(res.speed.effective_commit_to_green_p95_s).toBe(7260);
  });

  test('step invariants: clock skew clamp, null skip, 1s rounding scaling, free-tests.yml:594 & YAML-enriched checkout, and mixed classified/unclassified cohorts', () => {
    expect(classifyStepBucket('Read the Playwright version for the browser cache key')).toBe('running');
    expect(classifyStepBucket('Test install.sh')).toBe('running');
    expect(classifyStepBucket('Pull repo', { index: 0, stableId: 's0', uses: 'actions/checkout@v4' })).toBe('checkout');
    expect(classifyStepBucket('Persist browser binaries', { index: 1, stableId: 's1', uses: 'actions/cache/save@v4' })).toBe('cache_save');

    const wf = parseWorkflowYaml('.github/workflows/ci.yml', [
      'name: CI',
      'on: pull_request',
      'jobs:',
      '  unit:',
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 10',
      '    steps:',
      '      - name: Pull repo',
      '        uses: actions/checkout@v4',
      '      - name: Read the Playwright version for the browser cache key',
      '        run: echo 1.48',
    ].join('\n'));

    const baseMs = Date.parse('2026-12-08T10:00:00Z');
    const runs: HistoryRun[] = [];
    const jobsByAttempt = new Map<string, HistoryJob[]>();
    for (let i = 0; i < 6; i++) {
      const b = baseMs - i * 3600_000;
      const id = 300 + i;
      runs.push(makeRun({ id, workflowPath: wf.file, headSha: 'st' + i, baseMs: b, elapsedS: 20 }));
      if (i < 4) {
        jobsByAttempt.set(id + ':1', [
          makeJob({
            id: id * 10 + 1, runId: id, name: 'unit', baseMs: b, createdOffsetS: 5, startOffsetS: 0, endOffsetS: 20,
            steps: [
              { number: 1, name: 'Pull repo', startOffsetS: 0, endOffsetS: 10 },
              { number: 2, name: 'Read the Playwright version for the browser cache key', startOffsetS: 10, endOffsetS: 25 },
              { number: 3, name: 'Skewed step', startOffsetS: 15, endOffsetS: 13 },
            ],
          }),
          makeJob({ id: id * 10 + 2, runId: id, name: 'skipped-job', conclusion: 'skipped', baseMs: b, startOffsetS: null, endOffsetS: null }),
        ]);
      } else {
        jobsByAttempt.set(id + ':1', [
          makeJob({ id: id * 10 + 1, runId: id, name: 'unit', baseMs: b, startOffsetS: 0, endOffsetS: 500, steps: [] }),
        ]);
      }
    }

    const res = analyzeRepoSpeed({
      repo: 'acme/app',
      repoRoot: '',
      visibility: 'public',
      windowStart: isoAt(baseMs - 86_400_000, 0),
      windowEnd: isoAt(baseMs, 0),
      samplingBasis: 'focused_pr',
      workflows: [wf],
      phase1Runs: runs,
      selectedRuns: runs,
      jobsByRunAttempt: jobsByAttempt,
      thresholds: DEFAULT_THRESHOLDS,
    });

    expect(res.speed.step_breakdown).toBe('partial');
    expect(res.speed.clock_skew_clamped).toBeGreaterThan(0);
    expect(res.speed.jobs_skipped).toBe(4);
    expect(Number.isFinite(res.speed.setup_p50_s!)).toBe(true);
    expect(Number.isFinite(res.speed.running_p50_s!)).toBe(true);
    expect(res.speed.setup_p50_s! + res.speed.running_p50_s!).toBeLessThanOrEqual(20.01);
    expect(res.speed.running_p50_s!).toBeLessThan(20);
    expect(res.speed.unclassified_active_p50_s).toBe(500);
  });

  test('cohort separation splits docs-only fast runs (<30% jobs) from full-suite runs, handles templated names, cyclic needs, and drifted git revisions', () => {
    const mkDagNode = (id: string, activeS: number) => ({
      id, workflowPath: '.github/workflows/ci.yml', jobName: id, yamlJobId: id, logicalKey: id,
      activeS, waitingS: 0, setupS: null, runningS: null, startMs: null, endMs: null,
      needsYamlIds: [], isGating: true, isPaidOnRepo: false, ratePerMinUsd: 0,
    });
    const cycleRes = solveDagCriticalPath(
      [mkDagNode('a', 10), mkDagNode('b', 20)],
      new Map([['a', ['b']], ['b', ['a']]]),
    );
    expect(cycleRes.hasCycle).toBe(true);

    const gitDir = makeDir('ci-speed-drift-');
    expect(gitRun(gitDir, ['init', '-b', 'main']).status).toBe(0);
    expect(gitRun(gitDir, ['config', 'user.email', 't@example.com']).status).toBe(0);
    expect(gitRun(gitDir, ['config', 'user.name', 'T']).status).toBe(0);
    writeFiles(gitDir, {
      '.github/workflows/ci.yml': 'name: CI\non: pull_request\njobs:\n  j1: { name: "Shard ${{ matrix.shard }}", runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo old }] }\n',
    });
    expect(gitRun(gitDir, ['add', '.']).status).toBe(0);
    expect(gitRun(gitDir, ['commit', '-m', 'v1']).status).toBe(0);
    const oldSha = gitRun(gitDir, ['rev-parse', 'HEAD']).stdout.trim();
    const newYaml = 'name: CI\non: pull_request\njobs:\n  j1: { name: "Shard ${{ matrix.shard }}", runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo new }] }\n';
    writeFiles(gitDir, { '.github/workflows/ci.yml': newYaml });
    const wf = parseWorkflowYaml('.github/workflows/ci.yml', newYaml);
    const baseMs = Date.parse('2026-12-08T10:00:00Z');
    const runs = [makeRun({ id: 1, workflowPath: wf.file, headSha: oldSha, baseMs, elapsedS: 50 })];
    const jobsByAttempt = new Map<string, HistoryJob[]>([
      ['1:1', [makeJob({ id: 11, runId: 1, name: 'Shard 1', baseMs, startOffsetS: 0, endOffsetS: 50 })]],
    ]);
    const driftRes = analyzeRepoSpeed({
      repo: 'acme/app',
      repoRoot: gitDir,
      visibility: 'public',
      windowStart: isoAt(baseMs - 86_400_000, 0),
      windowEnd: isoAt(baseMs, 0),
      samplingBasis: 'focused_pr',
      workflows: [wf],
      phase1Runs: runs,
      selectedRuns: runs,
      jobsByRunAttempt: jobsByAttempt,
      thresholds: DEFAULT_THRESHOLDS,
    });
    expect(driftRes.speed.gate_basis).toBe('observed_workflow_elapsed');

    const cohortWf = parseWorkflowYaml('.github/workflows/ci.yml', [
      'name: CI',
      'on: pull_request',
      'jobs:',
      '  j1: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo 1 }] }',
      '  j2: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo 2 }] }',
      '  j3: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo 3 }] }',
      '  j4: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo 4 }] }',
      '  j5: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo 5 }] }',
      '  j6: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo 6 }] }',
    ].join('\n'));
    const cRuns: HistoryRun[] = [];
    const cJobs = new Map<string, HistoryJob[]>();
    for (let i = 0; i < 5; i++) {
      const id = 400 + i;
      cRuns.push(makeRun({ id, workflowPath: cohortWf.file, headSha: 'full' + i, baseMs, elapsedS: 120 }));
      cJobs.set(id + ':1', [1, 2, 3, 4, 5, 6].map((n) => makeJob({ id: id * 10 + n, runId: id, name: 'j' + n, baseMs, startOffsetS: 0, endOffsetS: 120 })));
    }
    for (let i = 0; i < 3; i++) {
      const id = 450 + i;
      cRuns.push(makeRun({ id, workflowPath: cohortWf.file, headSha: 'docs' + i, baseMs, elapsedS: 5 }));
      cJobs.set(id + ':1', [makeJob({ id: id * 10 + 1, runId: id, name: 'j1', baseMs, startOffsetS: 0, endOffsetS: 5 })]);
    }
    const cohortRes = analyzeRepoSpeed({
      repo: 'acme/app',
      repoRoot: '',
      visibility: 'public',
      windowStart: isoAt(baseMs - 86_400_000, 0),
      windowEnd: isoAt(baseMs, 0),
      samplingBasis: 'focused_pr',
      workflows: [cohortWf],
      phase1Runs: cRuns,
      selectedRuns: cRuns,
      jobsByRunAttempt: cJobs,
      thresholds: DEFAULT_THRESHOLDS,
    });
    expect(cohortRes.speed.cohorts.length).toBe(2);
    expect(cohortRes.speed.wall_p50_s).toBe(120);
  });

  test('CI-13 fires on explicit shard skew + unsharded long pole, abstains on Node 20/22/24 matrix, and neutral queue-wait requires >=5 independent heads', () => {
    const wf = parseWorkflowYaml('.github/workflows/ci.yml', [
      'name: CI',
      'on: pull_request',
      'jobs:',
      '  unit:',
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 10',
      '    strategy:',
      '      matrix:',
      '        shard: [1, 2, 3]',
      '    steps: [{ run: echo shard }]',
      '  compat:',
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 10',
      '    strategy:',
      '      matrix:',
      '        node: [20, 22, 24]',
      '    steps: [{ run: echo node }]',
      '  monolith:',
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 10',
      '    steps: [{ run: echo big }]',
    ].join('\n'));

    const baseMs = Date.parse('2026-12-08T10:00:00Z');
    const runs: HistoryRun[] = [];
    const jobsByAttempt = new Map<string, HistoryJob[]>();
    for (let i = 0; i < 6; i++) {
      const b = baseMs - i * 3600_000;
      const id = 500 + i;
      runs.push(makeRun({ id, workflowPath: wf.file, headSha: 'h' + i, baseMs: b, elapsedS: 150 }));
      jobsByAttempt.set(id + ':1', [
        makeJob({ id: id * 10 + 1, runId: id, name: 'unit (1)', baseMs: b, createdOffsetS: 0, startOffsetS: 20, endOffsetS: 120 }),
        makeJob({ id: id * 10 + 2, runId: id, name: 'unit (2)', baseMs: b, createdOffsetS: 0, startOffsetS: 20, endOffsetS: 60 }),
        makeJob({ id: id * 10 + 3, runId: id, name: 'unit (3)', baseMs: b, createdOffsetS: 0, startOffsetS: 20, endOffsetS: 60 }),
        makeJob({ id: id * 10 + 4, runId: id, name: 'compat (20)', baseMs: b, createdOffsetS: 0, startOffsetS: 0, endOffsetS: 120 }),
        makeJob({ id: id * 10 + 5, runId: id, name: 'compat (22)', baseMs: b, createdOffsetS: 0, startOffsetS: 0, endOffsetS: 30 }),
        makeJob({ id: id * 10 + 6, runId: id, name: 'compat (24)', baseMs: b, createdOffsetS: 0, startOffsetS: 0, endOffsetS: 30 }),
        makeJob({
          id: id * 10 + 7, runId: id, name: 'monolith', baseMs: b, createdOffsetS: 0, startOffsetS: 0, endOffsetS: 130,
          steps: [
            { number: 1, name: 'Set up job', startOffsetS: 0, endOffsetS: 30 },
            { number: 2, name: 'Run tests', startOffsetS: 30, endOffsetS: 130 },
          ],
        }),
      ]);
    }

    const res = analyzeRepoSpeed({
      repo: 'acme/app',
      repoRoot: '',
      visibility: 'private',
      windowStart: isoAt(baseMs - 86_400_000, 0),
      windowEnd: isoAt(baseMs, 0),
      samplingBasis: 'focused_pr',
      workflows: [wf],
      phase1Runs: runs,
      selectedRuns: runs,
      jobsByRunAttempt: jobsByAttempt,
      thresholds: DEFAULT_THRESHOLDS,
    });

    const skewFindings = res.findings.filter((f) => f.id === 'CI-13' && f.category === 'shard-skew');
    expect(skewFindings.length).toBe(1);
    expect(skewFindings[0]!.title).toContain('unit');
    expect(skewFindings[0]!.severity).toBe('high');
    expect(res.speed.shard_groups.some((sg) => sg.group.includes('compat'))).toBe(false);

    const unsharded = res.findings.find((f) => f.id === 'CI-13' && f.category === 'unsharded-long-pole' && f.key_path === 'jobs.monolith');
    expect(unsharded).toBeDefined();
    expect(unsharded!.estimated_delta_runner_min).toBeGreaterThan(0);
    expect(unsharded!.estimated_delta_usd).toBeGreaterThan(0);

    expect(res.speed.queue_wait.elevated).toBe(true);
    expect(res.speed.queue_wait.distinct_heads_affected).toBe(6);
    expect(res.speed.queue_wait.note.toLowerCase()).not.toContain('ubicloud');

    const sameHeadRuns = runs.map((r) => ({ ...r, head_sha: 'only-one-head' }));
    const resSame = analyzeRepoSpeed({
      repo: 'acme/app',
      repoRoot: '',
      visibility: 'public',
      windowStart: isoAt(baseMs - 86_400_000, 0),
      windowEnd: isoAt(baseMs, 0),
      samplingBasis: 'focused_pr',
      workflows: [wf],
      phase1Runs: sameHeadRuns,
      selectedRuns: sameHeadRuns,
      jobsByRunAttempt: jobsByAttempt,
      thresholds: DEFAULT_THRESHOLDS,
    });
    expect(resSame.speed.queue_wait.elevated).toBe(false);
  });

  test('CI-14 runtime: slow restore emits a non-blocking candidate lead, save-tax emits open, no hit rate or net-negative verdict is inferred, and fast install suppresses static CI-14', () => {
    const wf = parseWorkflowYaml('.github/workflows/ci.yml', [
      'name: CI',
      'on: pull_request',
      'jobs:',
      '  warm-only: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo warm }] }',
      '  bad-cache: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo bad }] }',
      '  save-tax: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo tax }] }',
      '  fast-install: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: npm ci }] }',
    ].join('\n'));

    const baseMs = Date.parse('2026-12-08T10:00:00Z');
    const runs: HistoryRun[] = [];
    const jobsByAttempt = new Map<string, HistoryJob[]>();
    for (let i = 0; i < 6; i++) {
      const b = baseMs - i * 3600_000;
      const id = 600 + i;
      runs.push(makeRun({ id, workflowPath: wf.file, headSha: 'c' + i, baseMs: b, elapsedS: 80 }));
      const isCold = i < 3;
      jobsByAttempt.set(id + ':1', [
        makeJob({
          id: id * 10 + 1, runId: id, name: 'warm-only', baseMs: b, startOffsetS: 0, endOffsetS: 40,
          steps: [
            { number: 1, name: 'Cache Playwright browsers', startOffsetS: 0, endOffsetS: 25 },
            { number: 2, name: 'npm ci', startOffsetS: 25, endOffsetS: 30 },
            { number: 3, name: 'Run tests', startOffsetS: 30, endOffsetS: 40 },
          ],
        }),
        makeJob({
          id: id * 10 + 2, runId: id, name: 'bad-cache', baseMs: b, startOffsetS: 0, endOffsetS: 60,
          steps: isCold
            ? [
                { number: 1, name: 'Cache node_modules', startOffsetS: 0, endOffsetS: 2 },
                { number: 2, name: 'npm ci', startOffsetS: 2, endOffsetS: 22 },
                { number: 3, name: 'Post Cache node_modules', startOffsetS: 22, endOffsetS: 40 },
              ]
            : [
                { number: 1, name: 'Cache node_modules', startOffsetS: 0, endOffsetS: 30 },
                { number: 2, name: 'npm ci', startOffsetS: 30, endOffsetS: 45 },
              ],
        }),
        makeJob({
          id: id * 10 + 3, runId: id, name: 'save-tax', baseMs: b, startOffsetS: 0, endOffsetS: 50,
          steps: [
            { number: 1, name: 'Cache cargo', startOffsetS: 0, endOffsetS: 5 },
            { number: 2, name: 'Run tests', startOffsetS: 5, endOffsetS: 30 },
            { number: 3, name: 'Post Cache cargo', startOffsetS: 30, endOffsetS: 50 },
          ],
        }),
        makeJob({
          id: id * 10 + 4, runId: id, name: 'fast-install', baseMs: b, startOffsetS: 0, endOffsetS: 20,
          steps: [
            { number: 1, name: 'npm ci', startOffsetS: 0, endOffsetS: 6 },
            { number: 2, name: 'Run tests', startOffsetS: 6, endOffsetS: 20 },
          ],
        }),
      ]);
    }

    const res = analyzeRepoSpeed({
      repo: 'acme/app',
      repoRoot: '',
      visibility: 'public',
      windowStart: isoAt(baseMs - 86_400_000, 0),
      windowEnd: isoAt(baseMs, 0),
      samplingBasis: 'focused_pr',
      workflows: [wf],
      phase1Runs: runs,
      selectedRuns: runs,
      jobsByRunAttempt: jobsByAttempt,
      thresholds: DEFAULT_THRESHOLDS,
    });

    const warmFinding = res.findings.find((f) => (f.key_path ?? '').includes('warm-only'));
    expect(warmFinding?.status).toBe('candidate');
    // Step timings cannot prove cache hits or misses: no net-negative verdict and no hit rate, only measured durations.
    expect(res.findings.some((f) => f.category === 'cache-net-negative')).toBe(false);
    const warmLead = res.speed.cache_leads.find((cl) => cl.job === 'warm-only');
    expect(warmLead?.cache_p50_s).toBe(25);
    expect(res.speed.cache_leads.some((cl) => 'hit_rate_pct' in cl || 'cold_evidence' in cl)).toBe(false);
    expect(res.findings.find((f) => (f.key_path ?? '').includes('save-tax') && f.category === 'cache-save-tax')?.status).toBe('open');
    expect(res.suppressedStaticCi14Keys.has('acme/app::.github/workflows/ci.yml::fast-install')).toBe(true);
    const resDedup = analyzeRepoSpeed({
      repo: 'acme/app',
      repoRoot: '',
      visibility: 'public',
      windowStart: isoAt(baseMs - 86_400_000, 0),
      windowEnd: isoAt(baseMs, 0),
      samplingBasis: 'focused_pr',
      workflows: [wf],
      phase1Runs: runs,
      selectedRuns: runs,
      jobsByRunAttempt: jobsByAttempt,
      thresholds: DEFAULT_THRESHOLDS,
      ci03cCoveredJobs: new Set(['.github/workflows/ci.yml::save-tax']),
    });
    expect(resDedup.findings.some((f) => (f.key_path ?? '').includes('save-tax') && f.category === 'cache-save-tax')).toBe(false);
  });
});

describe('Suite D: DX, CLI contracts & security hardening', () => {
  test('always-on secret redaction scrubs synthetic tokens from invalid argv & HTTP error bodies even without --public-safe', async () => {
    const dir = makeDir('ci-speed-redact-');
    const fakeGhp = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
    const fakeUrlCred = 'https://alice:' + 'supersecretpass' + '@internal.invalid/hook';

    let errArgv = '';
    const cArgv = await ciAuditMain(
      ['speed', '--root', dir, '--bad-flag=' + fakeGhp],
      { stdout: () => {}, stderr: (s) => { errArgv += s; }, cwd: () => dir },
    );
    expect(cArgv).toBe(2);
    expect(errArgv).not.toContain(fakeGhp);
    expect(errArgv).toContain('docs/troubleshooting.md#ci-audit-usage');

    const fetchTransport = new FetchGitHubTransport({
      token: 'test-token',
      maxRetries: 0,
      fetchFn: (async () =>
        new Response(JSON.stringify({ message: 'upstream failed for ' + fakeGhp + ' at ' + fakeUrlCred }), {
          status: 500,
          headers: { 'x-github-request-id': 'REQ-123' },
        })) as unknown as typeof fetch,
    });
    let caughtMsg = '';
    try {
      await fetchTransport.getJson('repos/acme/app');
    } catch (err) {
      caughtMsg = err instanceof Error ? err.message : String(err);
    }
    expect(caughtMsg).toContain('HTTP 500');
    expect(caughtMsg).not.toContain(fakeGhp);
    expect(caughtMsg).not.toContain('supersecretpass');
  });

  test('flag allowlist, malformed --repo, repeated --repo, coincident --out/--markdown-out, and partial second-write failure all fail cleanly', async () => {
    const dir = makeDir('ci-speed-cli-');
    writeFiles(dir, {
      '.github/workflows/ci.yml': 'name: CI\non: pull_request\njobs:\n  j: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo 1 }] }\n',
    });

    let networkCalls = 0;
    const guardTransport: HistoryTransport = {
      getRateLimitSnapshot: () => ({ remaining: 4900, resetAtMs: Date.now() + 3600_000 }),
      async getJson(): Promise<TransportResponse> {
        networkCalls++;
        return { status: 200, headers: {}, data: {} };
      },
    };

    let errFlag = '';
    expect(
      await ciAuditMain(['speed', '--root', dir, '--repo', 'acme/app', '--offline', '--json'], {
        stdout: () => {}, stderr: (s) => { errFlag += s; }, cwd: () => dir, transport: guardTransport,
      }),
    ).toBe(2);
    expect(networkCalls).toBe(0);
    const parsedErr = JSON.parse(errFlag);
    expect(parsedErr.code).toBe('CI_AUDIT_USAGE');
    expect(parsedErr.docs_url).toContain('docs/troubleshooting.md');
    expect(parsedErr.recovery.side_effect).toBe('none');

    expect(
      await ciAuditMain(['speed', '--root', dir, '--repo', 'acme/a', '--repo', 'acme/b'], {
        stdout: () => {}, stderr: () => {}, cwd: () => dir, transport: guardTransport,
      }),
    ).toBe(2);

    for (const badRepo of ['../../etc/passwd', 'not-a-slug', 'a/b/c', '-bad/repo']) {
      expect(
        await ciAuditMain(['speed', '--root', dir, '--repo', badRepo], {
          stdout: () => {}, stderr: () => {}, cwd: () => dir, transport: guardTransport,
        }),
      ).toBe(2);
    }
    expect(networkCalls).toBe(0);

    const sameFile = path.join(dir, 'out.json');
    expect(
      await ciAuditMain(['static', '--root', dir, '--out', sameFile, '--markdown-out', sameFile], {
        stdout: () => {}, stderr: () => {}, cwd: () => dir,
      }),
    ).toBe(2);

    const okOut = path.join(dir, 'good.json');
    const badMdDir = path.join(dir, 'is-a-dir');
    fs.mkdirSync(badMdDir);
    let errPartial = '';
    const cPart = await ciAuditMain(
      ['static', '--root', dir, '--out', okOut, '--markdown-out', badMdDir, '--json'],
      { stdout: () => {}, stderr: (s) => { errPartial += s; }, cwd: () => dir },
    );
    expect(cPart).toBe(2);
    expect(fs.existsSync(okOut)).toBe(true);
    const partJson = JSON.parse(errPartial);
    expect(partJson.recovery.side_effect).toBe('partial');
    expect(partJson.recovery.committed_files).toContain(okOut);
  });

  test('unknown/duplicate --workflow exits 2 listing workflows; valid empty cohort returns typed null percentiles', async () => {
    const dir = makeDir('ci-speed-wf-empty-');
    writeFiles(dir, {
      '.github/workflows/a.yml': 'name: Same Name\non: pull_request\njobs:\n  j: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo 1 }] }\n',
      '.github/workflows/b.yml': 'name: Same Name\non: pull_request\njobs:\n  j: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo 2 }] }\n',
    });
    const nowMs = Date.parse('2026-12-08T12:00:00Z');
    const transport: HistoryTransport = {
      getRateLimitSnapshot: () => ({ remaining: 4900, resetAtMs: nowMs + 3600_000 }),
      async getJson(apiPath: string): Promise<TransportResponse> {
        if (apiPath === 'repos/acme/app') return { status: 200, headers: {}, data: { private: false, visibility: 'public' } };
        if (apiPath.startsWith('repos/acme/app/actions/workflows?')) {
          return {
            status: 200, headers: {}, data: {
              total_count: 2,
              workflows: [
                { id: 1, name: 'Same Name', path: '.github/workflows/a.yml', state: 'active' },
                { id: 2, name: 'Same Name', path: '.github/workflows/b.yml', state: 'active' },
              ],
            },
          };
        }
        if (apiPath.startsWith('repos/acme/app/actions/workflows/1/runs?')) {
          return {
            status: 200, headers: {}, data: {
              total_count: 1,
              workflow_runs: [{
                id: 1, workflow_id: 1, path: '.github/workflows/a.yml', name: 'Same Name', head_sha: 'x',
                head_branch: 'feat', event: 'pull_request', status: 'completed', conclusion: 'cancelled',
                run_attempt: 1, created_at: isoAt(nowMs - 3600_000, 0), run_started_at: isoAt(nowMs - 3600_000, 0), updated_at: isoAt(nowMs - 3600_000, 10),
              }],
            },
          };
        }
        return { status: 200, headers: {}, data: { jobs: [] } };
      },
    };

    let errUnknown = '';
    expect(
      await ciAuditMain(['speed', '--root', dir, '--repo', 'acme/app', '--workflow', 'missing.yml', '--no-cache'], {
        stdout: () => {}, stderr: (s) => { errUnknown += s; }, cwd: () => dir, transport, nowMs: () => nowMs,
      }),
    ).toBe(2);
    expect(errUnknown).toContain('.github/workflows/a.yml');

    let errDup = '';
    expect(
      await ciAuditMain(['speed', '--root', dir, '--repo', 'acme/app', '--workflow', 'Same Name', '--no-cache'], {
        stdout: () => {}, stderr: (s) => { errDup += s; }, cwd: () => dir, transport, nowMs: () => nowMs,
      }),
    ).toBe(2);
    expect(errDup.toLowerCase()).toContain('ambiguous');

    let outEmpty = '';
    expect(
      await ciAuditMain(['speed', '--root', dir, '--repo', 'acme/app', '--workflow', '.github/workflows/a.yml', '--no-cache', '--json'], {
        stdout: (s) => { outEmpty += s; }, stderr: () => {}, cwd: () => dir, transport, nowMs: () => nowMs,
      }),
    ).toBe(0);
    const rep = JSON.parse(outEmpty) as AuditReport;
    expect(rep.speed?.status).toBe('no_eligible_runs');
    expect(rep.speed?.wall_p50_s).toBeNull();
    expect(rep.speed?.wall_p95_s).toBeNull();
    expect(rep.speed?.runs_excluded_cancelled).toBe(1);
    expect(rep.speed?.note).toContain('--days 30');
  });

  test('10 KB adversarial shard job name parses in <5ms, GFM table escapes pipes/links, CI_AUDIT_SPEED precedes CI_AUDIT, and initConfigFile round-trips', () => {
    const evilName = 'test (' + 'a'.repeat(5000) + ' ' + 'b'.repeat(5000) + ')';
    const t0 = performance.now();
    const parsed = parseShardIdentityLinear(evilName);
    const dt = performance.now() - t0;
    expect(dt).toBeLessThan(5);
    expect(parsed).toBeNull();

    const escaped = escapeMarkdownTableCell('job | [click](https://evil.example)\nnext ![img](https://evil.example)', true);
    expect(escaped).toContain('\\|');
    expect(escaped).not.toContain('\n');
    expect(escaped).not.toContain('[click](');
    expect(escaped).not.toContain('![img](');

    const mockSpeed = {
      status: 'ok' as const,
      repo: 'acme/app',
      window_start: '2026-12-01T00:00:00Z',
      window_end: '2026-12-08T00:00:00Z',
      sampling_basis: 'focused_pr' as const,
      gate_basis: 'verified_terminal_gate' as const,
      step_breakdown: 'available' as const,
      workflows_profiled: ['.github/workflows/ci.yml'],
      distinct_heads: 6,
      runs_analyzed: 6,
      timing_only_runs: 0,
      runs_excluded_cancelled: 0,
      runs_excluded_failed: 0,
      jobs_skipped: 0,
      clock_skew_clamped: 0,
      wall_p50_s: 120,
      wall_p95_s: 150,
      waiting_p50_s: 2,
      waiting_p95_s: 5,
      setup_p50_s: 20,
      setup_p95_s: 25,
      running_p50_s: 100,
      running_p95_s: 125,
      unclassified_active_p50_s: null,
      unattributed_boot_p50_s: 1,
      rerun_rate_pct: 0,
      effective_commit_to_green_p95_s: 150,
      long_pole_job: 'unit | [bad](https://evil.example)',
      long_pole_p50_s: 120,
      cohorts: [],
      bottlenecks: [],
      top_steps: [],
      shard_groups: [],
      queue_wait: { waiting_p50_s: 2, waiting_p95_s: 5, distinct_heads_affected: 0, gating_jobs_sampled: 6, elevated: false, policy_wait_detected: false, note: 'ok' },
      cache_leads: [],
    };
    const trailer = formatSpeedSummaryLine(mockSpeed);
    expect(trailer.startsWith('CI_AUDIT_SPEED: wall_p50_s=120 wall_p95_s=150 waiting_p95_s=5 runs=6 heads=6 sampling=focused_pr long_pole=')).toBe(true);
    const mdLines = renderSpeedMarkdownSection(mockSpeed, true);
    expect(mdLines.join('\n')).not.toContain('[bad](');

    const report: AuditReport = {
      schema_version: 1,
      mode: 'speed',
      status: 'pass',
      coverage: 'exact',
      rates_as_of: '2026-12-01',
      repo_root: '/tmp/secret-root',
      generated_at: '2026-12-08T12:00:00Z',
      config_source: 'none',
      workflows_discovered: 1,
      workflows_parsed: 1,
      workflows_failed: [],
      checks: [],
      findings: [] as Finding[],
      waived_findings: [] as Finding[],
      expired_waivers: [],
      counts: { critical: 0, high: 0, medium: 0, low: 0, info: 0, unverified: 0, waived: 0, expired_waivers: 0 },
      speed: mockSpeed,
    };
    const rendered = renderTextReport(sanitizeReportForPublic(report), true).trim().split('\n');
    expect(rendered[rendered.length - 1]!.startsWith('CI_AUDIT:')).toBe(true);
    expect(rendered[rendered.length - 2]!.startsWith('CI_AUDIT_SPEED:')).toBe(true);

    const cfgDir = makeDir('ci-speed-cfg-');
    const dest = initConfigFile(cfgDir);
    const rawInit = JSON.parse(fs.readFileSync(dest, 'utf8'));
    expect(rawInit.thresholds.shard_skew_max).toBeUndefined();
    const loadedInit = loadWorktreeConfig(cfgDir);
    expect(loadedInit.config).not.toBeNull();

    rawInit.thresholds.shard_skew_max = 1.75;
    rawInit.speed = { ignore_workflows: ['docs.yml'], setup_step_patterns: ['^Install custom tool$'], shard_groups: { e2e: ['e2e-1', 'e2e-2'] } };
    fs.writeFileSync(dest, JSON.stringify(rawInit, null, 2));
    const loadedFloat = loadWorktreeConfig(cfgDir);
    expect(loadedFloat.config?.thresholds?.shard_skew_max).toBe(1.75);
    expect(loadedFloat.config?.speed?.shard_groups?.e2e).toEqual(['e2e-1', 'e2e-2']);
  });

  test('non-blocking CI-14 candidate lead stays exit 0 under --fail-on medium, and --public-safe crash emits safe incident_id locator', async () => {
    const dir = makeDir('ci-speed-cand-crash-');
    writeFiles(dir, {
      '.github/workflows/ci.yml': 'name: CI\non: pull_request\njobs:\n  warm-only: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo warm }] }\n',
    });
    const nowMs = Date.parse('2026-12-08T12:00:00Z');
    const warmTransport: HistoryTransport = {
      getRateLimitSnapshot: () => ({ remaining: 4900, resetAtMs: nowMs + 3600_000 }),
      async getJson(apiPath: string): Promise<TransportResponse> {
        if (apiPath === 'repos/acme/app') return { status: 200, headers: {}, data: { private: false, visibility: 'public' } };
        if (apiPath.startsWith('repos/acme/app/actions/workflows?')) {
          return { status: 200, headers: {}, data: { total_count: 1, workflows: [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }] } };
        }
        if (apiPath.startsWith('repos/acme/app/actions/workflows/1/runs?')) {
          const runs = Array.from({ length: 6 }, (_, i) => ({
            id: 900 + i, workflow_id: 1, path: '.github/workflows/ci.yml', name: 'CI', head_sha: 'w' + i,
            head_branch: 'feat', event: 'pull_request', status: 'completed', conclusion: 'success', run_attempt: 1,
            created_at: isoAt(nowMs - (i + 1) * 3600_000, 0), run_started_at: isoAt(nowMs - (i + 1) * 3600_000, 0), updated_at: isoAt(nowMs - (i + 1) * 3600_000, 40),
          }));
          return { status: 200, headers: {}, data: { total_count: 6, workflow_runs: runs } };
        }
        if (apiPath.includes('/jobs?')) {
          const b = nowMs - 7200_000;
          return {
            status: 200, headers: {}, data: {
              jobs: [{
                id: 910, name: 'warm-only', status: 'completed', conclusion: 'success',
                created_at: isoAt(b, 0), started_at: isoAt(b, 1), completed_at: isoAt(b, 41), labels: ['ubuntu-24.04'],
                steps: [
                  { number: 1, name: 'Cache Playwright browsers', conclusion: 'success', started_at: isoAt(b, 1), completed_at: isoAt(b, 26) },
                  { number: 2, name: 'Run tests', conclusion: 'success', started_at: isoAt(b, 26), completed_at: isoAt(b, 41) },
                ],
              }],
            },
          };
        }
        return { status: 404, headers: {}, data: {} };
      },
    };

    let outCand = '';
    const cCand = await ciAuditMain(
      ['speed', '--root', dir, '--repo', 'acme/app', '--workflow', 'ci.yml', '--fail-on', 'medium', '--no-cache', '--json'],
      { stdout: (s) => { outCand += s; }, stderr: () => {}, cwd: () => dir, transport: warmTransport, nowMs: () => nowMs },
    );
    // Warm-only candidate lead must NOT cause --fail-on medium to exit 1!
    expect(cCand).toBe(0);
    const repCand = JSON.parse(outCand) as AuditReport;
    expect(repCand.findings.some((f) => f.id === 'CI-14' && f.status === 'candidate')).toBe(true);

    // Unexpected internal error under --public-safe emits incident_id and $GSTACK_STATE_ROOT trace locator (no raw host dir)
    const crashTransport: HistoryTransport = {
      getRateLimitSnapshot: () => ({ remaining: 4900, resetAtMs: nowMs + 3600_000 }),
      async getJson(): Promise<TransportResponse> {
        throw new Error('boom inside ' + dir + '/secret');
      },
    };
    let errCrash = '';
    const cCrash = await ciAuditMain(
      ['speed', '--root', dir, '--repo', 'acme/app', '--public-safe', '--no-cache', '--json'],
      { stdout: () => {}, stderr: (s) => { errCrash += s; }, cwd: () => dir, transport: crashTransport, nowMs: () => nowMs },
    );
    expect(cCrash).toBe(70);
    expect(errCrash).toContain('incident_id=ci-');
    expect(errCrash).toContain('$GSTACK_STATE_ROOT');
    expect(errCrash).not.toContain(dir);
  });

  test('Pass 1 review hardening: public-safe links, JSON stderr repo scrub, CI-10 history scanners, ReDoS config, shard suffix, Install dependencies, work-conserving rebalance, parallel tie phase sum, green-commit guard, and CI-05 gate', async () => {
    // 1. Shard suffix preserves trailing t..z letters ("e2e unit_shard1" -> "e2e unit", NOT "e2e uni"!)
    expect(parseShardIdentityLinear('e2e unit_shard1')?.group).toBe('e2e unit');
    expect(parseShardIdentityLinear('e2e unix_shard1')?.group).toBe('e2e unix');
    expect(parseShardIdentityLinear('browser tests/shard-2')?.group).toBe('browser tests');

    // 2. "Install dependencies" classifies as install, and YAML step.run npm ci classifies as install
    expect(classifyStepBucket('Install dependencies')).toBe('install');
    expect(classifyStepBucket('Prepare deps', { index: 0, stableId: 's0', run: 'npm ci' })).toBe('install');

    // 3. Regex-shaped setup_step_patterns (nested quantifiers AND adjacent unbounded quantifiers) are rejected: patterns are literals, never regexes
    const badCfgDir = makeDir('ci-speed-redos-cfg-');
    writeFiles(badCfgDir, {
      '.gstack/ci-audit.json': JSON.stringify({
        schema_version: 1,
        speed: { setup_step_patterns: ['(a+)+$'] },
      }),
    });
    expect(() => loadWorktreeConfig(badCfgDir)).toThrow(/not regular expressions/i);
    writeFiles(badCfgDir, {
      '.gstack/ci-audit.json': JSON.stringify({
        schema_version: 1,
        speed: { setup_step_patterns: ['.*.*.*.*.*.*.*.*.*.*.*.*x'] },
      }),
    });
    expect(() => loadWorktreeConfig(badCfgDir)).toThrow(/not regular expressions/i);

    // 4. CI-10 leaves history-walking secret scanners (gitleaks, git log --all) alone (does NOT recommend fetch-depth: 1!)
    const histScanDir = makeDir('ci-speed-gitleaks-');
    writeFiles(histScanDir, {
      '.github/workflows/sec.yml': [
        'name: Secret Scan',
        'on: pull_request',
        'jobs:',
        '  secrets:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '        with: { fetch-depth: 0 }',
        '      - run: gitleaks detect --source .',
      ].join('\n'),
    });
    const histScanRep = runStaticAudit({ repoRoot: histScanDir, todayIsoDate: '2026-12-08' }).report;
    expect(histScanRep.findings.filter((f) => f.id === 'CI-10')).toEqual([]);

    // 5. JSON stderr error NEVER echoes invalid/credential-bearing --repo into context.repo
    let jsonErr = '';
    const badRepoArg = 'https://user:secretpass@evil.invalid/org/repo';
    expect(
      await ciAuditMain(['speed', '--root', histScanDir, '--repo', badRepoArg, '--json', '--public-safe'], {
        stdout: () => {}, stderr: (s) => { jsonErr += s; }, cwd: () => histScanDir,
      }),
    ).toBe(2);
    expect(jsonErr).not.toContain('secretpass');
    expect(JSON.parse(jsonErr).context.repo).toBeNull();

    // 6. End-to-end speed --public-safe neutralizes Markdown links in rendered speed tables
    const linkDir = makeDir('ci-speed-link-e2e-');
    writeFiles(linkDir, {
      '.github/workflows/ci.yml': 'name: CI\non: pull_request\njobs:\n  j: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo 1 }] }\n',
    });
    const nowMs = Date.parse('2026-12-08T12:00:00Z');
    const linkTransport: HistoryTransport = {
      getRateLimitSnapshot: () => ({ remaining: 4900, resetAtMs: nowMs + 3600_000 }),
      async getJson(apiPath: string): Promise<TransportResponse> {
        if (apiPath === 'repos/acme/app') return { status: 200, headers: {}, data: { private: false, visibility: 'public' } };
        if (apiPath.startsWith('repos/acme/app/actions/workflows?')) {
          return { status: 200, headers: {}, data: { total_count: 1, workflows: [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }] } };
        }
        if (apiPath.startsWith('repos/acme/app/actions/workflows/1/runs?')) {
          return {
            status: 200, headers: {}, data: {
              total_count: 1,
              workflow_runs: [{
                id: 1, workflow_id: 1, path: '.github/workflows/ci.yml', name: 'CI', head_sha: 'a',
                head_branch: 'feat', event: 'pull_request', status: 'completed', conclusion: 'success', run_attempt: 1,
                created_at: isoAt(nowMs - 3600_000, 0), run_started_at: isoAt(nowMs - 3600_000, 0), updated_at: isoAt(nowMs - 3600_000, 30),
              }],
            },
          };
        }
        return {
          status: 200, headers: {}, data: {
            jobs: [{
              id: 11, name: '[Fix CI here](https://evil.invalid)', status: 'completed', conclusion: 'success',
              created_at: isoAt(nowMs - 3600_000, 0), started_at: isoAt(nowMs - 3600_000, 1), completed_at: isoAt(nowMs - 3600_000, 31),
              labels: ['ubuntu-24.04'], steps: [],
            }],
          },
        };
      },
    };
    let pubMd = '';
    expect(
      await ciAuditMain(['speed', '--root', linkDir, '--repo', 'acme/app', '--workflow', 'ci.yml', '--public-safe', '--no-cache'], {
        stdout: (s) => { pubMd += s; }, stderr: () => {}, cwd: () => linkDir, transport: linkTransport, nowMs: () => nowMs,
      }),
    ).toBe(0);
    expect(pubMd).not.toContain('[Fix CI here](');

    // 7. Parallel tied 60s jobs produce wall=60 and running=60 (NOT 120!), and commit with 1 green + 1 red workflow is NOT green
    const tieYaml = [
      'name: Tie',
      'on: pull_request',
      'jobs:',
      '  a: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo a }] }',
      '  b: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo b }] }',
      '  gate: { runs-on: ubuntu-24.04, timeout-minutes: 5, needs: [a, b], steps: [{ run: echo g }] }',
    ].join('\n');
    const { repoRoot: tieRoot, headShas: tieHeads } = commitWorkflowRepo('.github/workflows/tie.yml', tieYaml);
    const tieWf = parseWorkflowYaml('.github/workflows/tie.yml', tieYaml);
    const bMs = Date.parse('2026-12-08T10:00:00Z');
    const tieRuns = Array.from({ length: 5 }, (_, i) => makeRun({ id: 700 + i, workflowPath: tieWf.file, headSha: tieHeads[i]!, baseMs: bMs - i * 3600_000, elapsedS: 65 }));
    const phase1WithFailedSibling = [
      makeRun({ id: 800, workflowId: 1, workflowPath: '.github/workflows/lint.yml', headSha: 'mixed-sha', baseMs: bMs, elapsedS: 60, conclusion: 'success' }),
      makeRun({ id: 801, workflowId: 2, workflowPath: '.github/workflows/test.yml', headSha: 'mixed-sha', baseMs: bMs, elapsedS: 90, conclusion: 'failure' }),
    ];
    const tieJobs = new Map<string, HistoryJob[]>();
    for (const r of tieRuns) {
      const rb = Date.parse(r.created_at);
      tieJobs.set(r.id + ':1', [
        makeJob({ id: r.id * 10 + 1, runId: r.id, name: 'a', baseMs: rb, startOffsetS: 0, endOffsetS: 60, steps: [{ number: 1, name: 'Run tests', startOffsetS: 0, endOffsetS: 60 }] }),
        makeJob({ id: r.id * 10 + 2, runId: r.id, name: 'b', baseMs: rb, startOffsetS: 0, endOffsetS: 60, steps: [{ number: 1, name: 'Run tests', startOffsetS: 0, endOffsetS: 60 }] }),
        makeJob({ id: r.id * 10 + 3, runId: r.id, name: 'gate', baseMs: rb, startOffsetS: 60, endOffsetS: 65, steps: [{ number: 1, name: 'Verify', startOffsetS: 60, endOffsetS: 65 }] }),
      ]);
    }
    const tieRes = analyzeRepoSpeed({
      repo: 'acme/app', repoRoot: tieRoot, visibility: 'public',
      windowStart: isoAt(bMs - 86_400_000, 0), windowEnd: isoAt(bMs, 0),
      samplingBasis: 'focused_pr', workflows: [tieWf],
      phase1Runs: phase1WithFailedSibling, selectedRuns: tieRuns, jobsByRunAttempt: tieJobs, thresholds: DEFAULT_THRESHOLDS,
    });
    expect(tieRes.speed.wall_p50_s).toBe(65);
    expect(tieRes.speed.running_p50_s).toBe(65); // Single realizable path (60 + 5), NOT 125!
    expect(tieRes.speed.effective_commit_to_green_p95_s).toBeNull(); // mixed-sha never went green!

    // 8. Work-conserving shard rebalance counterfactual: 120s + 60s shards -> balanced 90s -> 30s saved (NOT 60s!)
    const shYaml = [
      'name: Shards',
      'on: pull_request',
      'jobs:',
      '  unit:',
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 10',
      '    strategy: { matrix: { shard: [1, 2] } }',
      '    steps: [{ run: echo s }]',
      '  gate:',
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 5',
      '    needs: [unit]',
      '    steps: [{ run: echo g }]',
    ].join('\n');
    const { repoRoot: shRoot, headShas: shHeads } = commitWorkflowRepo('.github/workflows/sh.yml', shYaml);
    const shWf = parseWorkflowYaml('.github/workflows/sh.yml', shYaml);
    const shRuns = Array.from({ length: 5 }, (_, i) => makeRun({ id: 900 + i, workflowPath: shWf.file, headSha: shHeads[i]!, baseMs: bMs - i * 3600_000, elapsedS: 125 }));
    const shJobs = new Map<string, HistoryJob[]>();
    for (const r of shRuns) {
      const rb = Date.parse(r.created_at);
      shJobs.set(r.id + ':1', [
        makeJob({ id: r.id * 10 + 1, runId: r.id, name: 'unit (1)', baseMs: rb, startOffsetS: 0, endOffsetS: 120 }),
        makeJob({ id: r.id * 10 + 2, runId: r.id, name: 'unit (2)', baseMs: rb, startOffsetS: 0, endOffsetS: 60 }),
        makeJob({ id: r.id * 10 + 3, runId: r.id, name: 'gate', baseMs: rb, startOffsetS: 120, endOffsetS: 125 }),
      ]);
    }
    const shRes = analyzeRepoSpeed({
      repo: 'acme/app', repoRoot: shRoot, visibility: 'public',
      windowStart: isoAt(bMs - 86_400_000, 0), windowEnd: isoAt(bMs, 0),
      samplingBasis: 'focused_pr', workflows: [shWf],
      phase1Runs: shRuns, selectedRuns: shRuns, jobsByRunAttempt: shJobs, thresholds: DEFAULT_THRESHOLDS,
    });
    // Shard skew is reported as measured (120s vs 60s), with no "seconds saved" estimate attached.
    const unitGroup = shRes.speed.shard_groups.find((g) => g.group === 'unit');
    expect([unitGroup?.max_shard_p50_s, unitGroup?.median_shard_p50_s, unitGroup?.wasted_tail_p50_s]).toEqual([120, 60, 60]);
    const unitBn = shRes.speed.bottlenecks.find((b) => b.job === 'unit');
    expect(unitBn?.lever).toBe('rebalance 2 shards (2x skew)');
    expect(unitBn && 'estimated_saved_p50_s' in unitBn).toBe(false);

    // 9. 1s Post-cache cleanup step does NOT trigger net-negative CI-14 without cold baseline
    const post1sRuns = Array.from({ length: 6 }, (_, i) => makeRun({ id: 950 + i, workflowPath: shWf.file, headSha: shHeads[i]!, baseMs: bMs - i * 3600_000, elapsedS: 40 }));
    const post1sJobs = new Map<string, HistoryJob[]>();
    for (const r of post1sRuns) {
      const rb = Date.parse(r.created_at);
      post1sJobs.set(r.id + ':1', [
        makeJob({
          id: r.id * 10 + 1, runId: r.id, name: 'unit (1)', baseMs: rb, startOffsetS: 0, endOffsetS: 40,
          steps: [
            { number: 1, name: 'Cache deps', startOffsetS: 0, endOffsetS: 20 },
            { number: 2, name: 'Run tests', startOffsetS: 20, endOffsetS: 39 },
            { number: 3, name: 'Post Cache deps', startOffsetS: 39, endOffsetS: 40 }, // 1s no-op cleanup!
          ],
        }),
      ]);
    }
    const post1sRes = analyzeRepoSpeed({
      repo: 'acme/app', repoRoot: shRoot, visibility: 'public',
      windowStart: isoAt(bMs - 86_400_000, 0), windowEnd: isoAt(bMs, 0),
      samplingBasis: 'focused_pr', workflows: [shWf],
      phase1Runs: post1sRuns, selectedRuns: post1sRuns, jobsByRunAttempt: post1sJobs, thresholds: DEFAULT_THRESHOLDS,
    });
    expect(post1sRes.findings.some((f) => f.id === 'CI-14' && f.status === 'open')).toBe(false);

    // 10. Existing CI-05 static candidate STILL exits 1 under --fail-on medium (backward-compat preserved)
    const ci05Dir = makeDir('ci-speed-ci05-compat-');
    writeFiles(ci05Dir, {
      '.github/workflows/paid.yml': [
        'name: Paid',
        'on: push',
        'jobs:',
        '  j:',
        '    runs-on: ubuntu-latest-4-cores',
        '    timeout-minutes: 10',
        '    steps: [{ run: echo hi }]',
      ].join('\n'),
    });
    const ci05Code = await ciAuditMain(['static', '--root', ci05Dir, '--fail-on', 'medium', '--today', '2026-12-08', '--json'], {
      stdout: () => {}, stderr: () => {}, cwd: () => ci05Dir,
    });
    expect(ci05Code).toBe(1);
  });

  test('Pass 2 outside-voice & adversarial-native hardening: all 14 fixes', async () => {
    const bMs = Date.parse('2026-12-08T12:00:00Z');
    const dir = makeDir('ci-speed-r2-fixes-');
    expect(gitRun(dir, ['init', '-b', 'main']).status).toBe(0);
    expect(gitRun(dir, ['remote', 'add', 'origin', 'https://github.com/acme/app.git']).status).toBe(0);
    writeFiles(dir, {
      '.github/workflows/ci.yml': 'name: CI\non: pull_request\njobs:\n  j: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo 1 }] }\n',
    });

    // 1. JSON stderr scrubs credential-shaped --repo from context.repo even on auth error
    const auth401Transport: HistoryTransport = {
      getRateLimitSnapshot: () => ({ remaining: 4900, resetAtMs: bMs + 3600_000 }),
      async getJson() { return { status: 401, headers: {}, data: { message: 'Bad credentials' } }; },
    };
    let credErr = '';
    const credRepo = `org/${['ghp', '1234567890abcdef1234567890abcdef1234'].join('_')}`;
    expect(
      await ciAuditMain(['speed', '--root', dir, '--repo', credRepo, '--json', '--public-safe', '--no-cache'], {
        stdout: () => {}, stderr: (s) => { credErr += s; }, cwd: () => dir, transport: auth401Transport, nowMs: () => bMs,
      }),
    ).toBe(3);
    expect(credErr).not.toContain('1234567890abcdef');
    expect(JSON.parse(credErr).context.repo).toBeNull();

    // 2. --snapshot-out colliding with --out or --markdown-out is rejected with exit 2
    const colPath = path.join(dir, 'same.json');
    expect(
      await ciAuditMain(['run', '--root', dir, '--offline', '--out', colPath, '--snapshot-out', colPath], {
        stdout: () => {}, stderr: () => {}, cwd: () => dir,
      }),
    ).toBe(2);

    // 3. setup_step_patterns accepts literal names with ^ / $ anchors and * wildcards, and rejects every regex construct
    for (const okPat of ['^Install*$', 'Hydrate custom toolchain', '^Set up *cache*', 'Install v1.2 tools$']) {
      writeFiles(dir, { '.gstack/ci-audit.json': JSON.stringify({ schema_version: 1, speed: { setup_step_patterns: [okPat] } }) });
      expect(() => loadWorktreeConfig(dir)).not.toThrow();
    }
    for (const badPat of ['a?a?a?a', 'a{1,40}b', 'a{2,}b*', '^Install.*$', 'a{1,3}b{2,4}', 'x\\+y\\*']) {
      writeFiles(dir, { '.gstack/ci-audit.json': JSON.stringify({ schema_version: 1, speed: { setup_step_patterns: [badPat] } }) });
      expect(() => loadWorktreeConfig(dir)).toThrow(/not regular expressions/i);
    }
    fs.rmSync(path.join(dir, '.gstack/ci-audit.json'), { force: true });

    // 4 & 14. --workflow filters PRs while paging (100 pushes on p1, 1 PR on p2) AND only fetches attempt 1 (maxAttempts: 1)
    let jobAttemptsFetched: number[] = [];
    const pagedTransport: HistoryTransport = {
      getRateLimitSnapshot: () => ({ remaining: 4900, resetAtMs: bMs + 3600_000 }),
      async getJson(apiPath: string): Promise<TransportResponse> {
        if (apiPath === 'repos/acme/app') return { status: 200, headers: {}, data: { private: false, visibility: 'public' } };
        if (apiPath.startsWith('repos/acme/app/actions/workflows?')) {
          return { status: 200, headers: {}, data: { total_count: 1, workflows: [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }] } };
        }
        if (apiPath.startsWith('repos/acme/app/actions/workflows/1/runs?')) {
          const isPage1 = apiPath.endsWith('&page=1');
          if (isPage1) {
            return {
              status: 200, headers: {}, data: {
                total_count: 101,
                workflow_runs: Array.from({ length: 100 }, (_, i) => ({
                  id: 1000 + i, workflow_id: 1, path: '.github/workflows/ci.yml', name: 'CI', head_sha: 'p' + i,
                  head_branch: 'main', event: 'push', status: 'completed', conclusion: 'success', run_attempt: 1,
                  created_at: isoAt(bMs - (i + 1) * 60_000, 0), run_started_at: isoAt(bMs - (i + 1) * 60_000, 0), updated_at: isoAt(bMs - (i + 1) * 60_000, 30),
                })),
              },
            };
          }
          return {
            status: 200, headers: {}, data: {
              total_count: 101,
              workflow_runs: [{
                id: 2001, workflow_id: 1, path: '.github/workflows/ci.yml', name: 'CI', head_sha: 'pr-sha',
                head_branch: 'feat', event: 'pull_request', status: 'completed', conclusion: 'success', run_attempt: 5,
                created_at: isoAt(bMs - 200 * 60_000, 0), run_started_at: isoAt(bMs - 200 * 60_000, 0), updated_at: isoAt(bMs - 200 * 60_000, 30),
              }],
            },
          };
        }
        const mAtt = apiPath.match(/attempts\/(\d+)\/jobs/);
        if (mAtt) jobAttemptsFetched.push(Number(mAtt[1]));
        return {
          status: 200, headers: {}, data: {
            jobs: [{
              id: 20011, name: 'j', status: 'completed', conclusion: 'success',
              created_at: isoAt(bMs - 200 * 60_000, 0), started_at: isoAt(bMs - 200 * 60_000, 120), completed_at: isoAt(bMs - 200 * 60_000, 150),
              labels: ['ubuntu-24.04'], steps: [],
            }],
          },
        };
      },
    };
    let pagedOut = '';
    expect(
      await ciAuditMain(['speed', '--root', dir, '--repo', 'acme/app', '--workflow', 'ci.yml', '--runs', '1', '--json', '--no-cache'], {
        stdout: (s) => { pagedOut += s; }, stderr: () => {}, cwd: () => dir, transport: pagedTransport, nowMs: () => bMs,
      }),
    ).toBe(0);
    const pagedRep = JSON.parse(pagedOut) as AuditReport;
    expect(pagedRep.speed?.runs_analyzed).toBe(1);
    expect(jobAttemptsFetched).toEqual([1]); // Never fetched attempts 2..5!
    // 8. Unverified-YAML wall time includes initial queue wait (120s wait + 30s run = 150s, NOT 30s!)
    expect(pagedRep.speed?.wall_p50_s).toBe(150);
    expect(pagedRep.speed?.waiting_p50_s).toBe(120);

    // 7. Independent terminal job (integration) alongside package(needs:[lint,unit]) stays gating
    const multiSinkWf = parseWorkflowYaml('.github/workflows/multi.yml', [
      'name: Multi',
      'on: pull_request',
      'jobs:',
      '  lint: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo l }] }',
      '  unit: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo u }] }',
      '  package: { runs-on: ubuntu-24.04, timeout-minutes: 10, needs: [lint, unit], steps: [{ run: echo p }] }',
      '  integration: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo i }] }',
    ].join('\n'));
    const multiGate = identifyGatingYamlJobIds(multiSinkWf);
    expect(multiGate.gatingIds.has('integration')).toBe(true);
    expect(multiGate.gatingIds.has('package')).toBe(true);
    expect(multiGate.hasTerminalAggregator).toBe(false);

    // 5. CI-13 unsharded-long-pole enforces min_speed_samples on distinct runIds (1 run w/ 5 matrix jobs != 5 runs)
    const matWf = parseWorkflowYaml('.github/workflows/mat.yml', [
      'name: Mat', 'on: pull_request',
      'jobs:',
      '  unit: { runs-on: ubuntu-24.04, timeout-minutes: 20, strategy: { matrix: { node: [18, 20, 21, 22, 24] } }, steps: [{ run: echo u }] }',
      '  smoke: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo s }] }',
    ].join('\n'));
    const matRuns = Array.from({ length: 5 }, (_, i) => makeRun({ id: 3000 + i, workflowPath: matWf.file, headSha: 'm' + i, baseMs: bMs - i * 3600_000, elapsedS: 200 }));
    const matJobs = new Map<string, HistoryJob[]>();
    // Only run 3000 runs the 5-member unit matrix; runs 3001..3004 run only smoke
    matJobs.set('3000:1', [18, 20, 21, 22, 24].map((v, idx) =>
      makeJob({ id: 30000 + idx, runId: 3000, name: `unit (${v})`, baseMs: bMs, startOffsetS: 0, endOffsetS: 200 }),
    ));
    for (let i = 1; i < 5; i++) {
      matJobs.set(`${3000 + i}:1`, [makeJob({ id: 31000 + i, runId: 3000 + i, name: 'smoke', baseMs: bMs - i * 3600_000, startOffsetS: 0, endOffsetS: 10 })]);
    }
    const matRes = analyzeRepoSpeed({
      repo: 'acme/app', repoRoot: null, visibility: 'public',
      windowStart: isoAt(bMs - 86_400_000, 0), windowEnd: isoAt(bMs, 0),
      samplingBasis: 'focused_pr', workflows: [matWf], phase1Runs: matRuns, selectedRuns: matRuns, jobsByRunAttempt: matJobs, thresholds: DEFAULT_THRESHOLDS,
    });
    expect(matRes.findings.filter((f) => f.id === 'CI-13' && f.category === 'unsharded-long-pole')).toEqual([]);

    // 6. Unrelated cache save does NOT taint hitting dependency cache as cold
    const twoCacheRuns = Array.from({ length: 6 }, (_, i) => makeRun({ id: 4000 + i, workflowPath: matWf.file, headSha: 'c' + i, baseMs: bMs - i * 3600_000, elapsedS: 60 }));
    const twoCacheJobs = new Map<string, HistoryJob[]>();
    for (let i = 0; i < 6; i++) {
      const rb = bMs - i * 3600_000;
      twoCacheJobs.set(`${4000 + i}:1`, [makeJob({
        id: 40000 + i, runId: 4000 + i, name: 'smoke', baseMs: rb, startOffsetS: 0, endOffsetS: 60,
        steps: [
          { number: 1, name: 'Cache deps', startOffsetS: 0, endOffsetS: 30 },
          { number: 2, name: 'Cache objects', startOffsetS: 30, endOffsetS: 35 },
          { number: 3, name: 'Install deps', startOffsetS: 35, endOffsetS: 40 },
          ...(i < 3 ? [{ number: 4, name: 'Post Cache objects', startOffsetS: 40, endOffsetS: 50 }] : []),
        ],
      })]);
    }
    const twoCacheRes = analyzeRepoSpeed({
      repo: 'acme/app', repoRoot: null, visibility: 'public',
      windowStart: isoAt(bMs - 86_400_000, 0), windowEnd: isoAt(bMs, 0),
      samplingBasis: 'focused_pr', workflows: [matWf], phase1Runs: twoCacheRuns, selectedRuns: twoCacheRuns, jobsByRunAttempt: twoCacheJobs, thresholds: DEFAULT_THRESHOLDS,
    });
    expect(twoCacheRes.findings.filter((f) => f.id === 'CI-14' && f.status === 'open' && f.title.includes('Cache deps'))).toEqual([]);

    // 9. Newer failed run (attempt 1) supersedes older green run (attempt 2) on same SHA/workflow
    const chronoPhase1: HistoryRun[] = [
      makeRun({ id: 5001, workflowId: 1, workflowPath: '.github/workflows/ci.yml', headSha: 'same-sha', baseMs: bMs - 600_000, elapsedS: 60, conclusion: 'success', runAttempt: 2 }),
      makeRun({ id: 5002, workflowId: 1, workflowPath: '.github/workflows/ci.yml', headSha: 'same-sha', baseMs: bMs - 300_000, elapsedS: 60, conclusion: 'failure', runAttempt: 1 }),
    ];
    const chronoRes = analyzeRepoSpeed({
      repo: 'acme/app', repoRoot: null, visibility: 'public',
      windowStart: isoAt(bMs - 86_400_000, 0), windowEnd: isoAt(bMs, 0),
      samplingBasis: 'focused_pr', workflows: [matWf], phase1Runs: chronoPhase1, selectedRuns: [], jobsByRunAttempt: new Map(), thresholds: DEFAULT_THRESHOLDS,
    });
    expect(chronoRes.speed.effective_commit_to_green_p95_s).toBeNull();

    // 10, 11, 12. CI-13 skew is measured (100s vs 20s) with no wall-savings estimate, second shard critical -> 100%, and no cost-delta estimate on bottlenecks
    const sh2Yaml = [
      'name: Sh2', 'on: pull_request',
      'jobs:',
      '  unit: { runs-on: self-hosted, timeout-minutes: 10, strategy: { matrix: { shard: [1, 2] } }, steps: [{ run: echo s }] }',
      '  slow: { runs-on: self-hosted, timeout-minutes: 10, steps: [{ run: echo x }] }',
      '  gate: { runs-on: self-hosted, timeout-minutes: 5, needs: [unit, slow], steps: [{ run: echo g }] }',
    ].join('\n');
    const { repoRoot: sh2Root, headShas: sh2Heads } = commitWorkflowRepo('.github/workflows/sh2.yml', sh2Yaml);
    const sh2Wf = parseWorkflowYaml('.github/workflows/sh2.yml', sh2Yaml);
    const sh2Runs = Array.from({ length: 5 }, (_, i) => makeRun({ id: 6000 + i, workflowPath: sh2Wf.file, headSha: sh2Heads[i]!, baseMs: bMs - i * 3600_000, elapsedS: 105 }));
    const sh2Jobs = new Map<string, HistoryJob[]>();
    for (const r of sh2Runs) {
      const rb = Date.parse(r.created_at);
      // Shard 1 is fast (20s), Shard 2 is slow & critical (100s) — listed SECOND!
      sh2Jobs.set(`${r.id}:1`, [
        makeJob({ id: r.id * 10 + 1, runId: r.id, name: 'unit (1)', baseMs: rb, startOffsetS: 0, endOffsetS: 20, labels: ['self-hosted', 'custom-arm'] }),
        makeJob({ id: r.id * 10 + 2, runId: r.id, name: 'unit (2)', baseMs: rb, startOffsetS: 0, endOffsetS: 100, labels: ['self-hosted', 'custom-arm'] }),
        makeJob({ id: r.id * 10 + 3, runId: r.id, name: 'slow', baseMs: rb, startOffsetS: 0, endOffsetS: 50, labels: ['self-hosted', 'custom-arm'] }),
        makeJob({ id: r.id * 10 + 4, runId: r.id, name: 'gate', baseMs: rb, startOffsetS: 100, endOffsetS: 105, labels: ['self-hosted', 'custom-arm'] }),
      ]);
    }
    const sh2Res = analyzeRepoSpeed({
      repo: 'acme/app', repoRoot: sh2Root, visibility: 'private',
      windowStart: isoAt(bMs - 86_400_000, 0), windowEnd: isoAt(bMs, 0),
      samplingBasis: 'focused_pr', workflows: [sh2Wf], phase1Runs: sh2Runs, selectedRuns: sh2Runs, jobsByRunAttempt: sh2Jobs, thresholds: DEFAULT_THRESHOLDS,
    });
    const skewFinding = sh2Res.findings.find((f) => f.id === 'CI-13' && f.category === 'shard-skew');
    expect(skewFinding).toBeDefined();
    expect(skewFinding!.title).toContain('+80s tail');
    expect('savings_wall_s' in skewFinding!).toBe(false);
    const unitBn = sh2Res.speed.bottlenecks.find((b) => b.job === 'unit');
    expect(unitBn?.critical_path_share_pct).toBe(100); // Shard 2 listed second still counted!
    const slowBn = sh2Res.speed.bottlenecks.find((b) => b.job === 'slow');
    expect(slowBn?.critical_path_share_pct).toBe(0);
    expect(slowBn && ('estimated_delta_usd' in slowBn || 'estimated_delta_runner_min' in slowBn)).toBe(false);

    // 13. Oversized local script causes speed to exit 4 (CI_AUDIT_INCOMPLETE)
    const bigScriptDir = makeDir('ci-speed-big-script-');
    expect(gitRun(bigScriptDir, ['init', '-b', 'main']).status).toBe(0);
    expect(gitRun(bigScriptDir, ['remote', 'add', 'origin', 'https://github.com/acme/app.git']).status).toBe(0);
    writeFiles(bigScriptDir, {
      '.github/workflows/ci.yml': 'name: CI\non: pull_request\njobs:\n  j: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo 1 }] }\n',
      'scripts/huge.sh': 'x'.repeat(2_200_000),
    });
    let incOut = '';
    expect(
      await ciAuditMain(['speed', '--root', bigScriptDir, '--repo', 'acme/app', '--workflow', 'ci.yml', '--runs', '1', '--json', '--no-cache'], {
        stdout: (s) => { incOut += s; }, stderr: () => {}, cwd: () => bigScriptDir, transport: pagedTransport, nowMs: () => bMs,
      }),
    ).toBe(4);
    expect(JSON.parse(incOut).coverage).toBe('lower_bound');
  });

  test('speed accuracy & hardening: per-head wall waves, pending heads, advisory needs, counterfactual savings, matrix CI-14, ignore_workflows, PR if-expr, --remote origin, queue-wait copy, waiver scope, proto needs, post-waiver summary, and public finding links', async () => {
    const bMs = Date.parse('2026-11-10T12:00:00Z');

    // 1. Per-head PR wall-clock wave aggregation: 6 heads running 20s lint + 200s tests in parallel -> wall_p50_s = 200 (NOT 20!)
    const lintWf = parseWorkflowYaml('.github/workflows/lint.yml', 'name: Lint\non: pull_request\njobs:\n  lint: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo l }] }\n');
    const testsWf = parseWorkflowYaml('.github/workflows/tests.yml', 'name: Tests\non: pull_request\njobs:\n  unit: { runs-on: ubuntu-24.04, timeout-minutes: 20, steps: [{ run: echo t }] }\n');
    const multiWfRuns: HistoryRun[] = [];
    const multiWfJobs = new Map<string, HistoryJob[]>();
    for (let i = 0; i < 6; i++) {
      const rb = bMs - i * 3600_000;
      const sha = `head-${i}`;
      const rLint = makeRun({ id: 7000 + i * 2, workflowId: 1, workflowPath: lintWf.file, headSha: sha, baseMs: rb, elapsedS: 20 });
      const rTests = makeRun({ id: 7001 + i * 2, workflowId: 2, workflowPath: testsWf.file, headSha: sha, baseMs: rb, elapsedS: 200 });
      multiWfRuns.push(rLint, rTests);
      multiWfJobs.set(`${rLint.id}:1`, [makeJob({ id: rLint.id * 10, runId: rLint.id, name: 'lint', baseMs: rb, startOffsetS: 0, endOffsetS: 20 })]);
      multiWfJobs.set(`${rTests.id}:1`, [makeJob({ id: rTests.id * 10, runId: rTests.id, name: 'unit', baseMs: rb, startOffsetS: 0, endOffsetS: 200 })]);
    }
    const multiWfRes = analyzeRepoSpeed({
      repo: 'acme/app', repoRoot: null, visibility: 'public',
      windowStart: isoAt(bMs - 86_400_000, 0), windowEnd: isoAt(bMs, 0),
      samplingBasis: 'focused_pr', workflows: [lintWf, testsWf], phase1Runs: multiWfRuns, selectedRuns: multiWfRuns, jobsByRunAttempt: multiWfJobs, thresholds: DEFAULT_THRESHOLDS,
    });
    expect(multiWfRes.speed.wall_p50_s).toBe(200);
    expect(multiWfRes.speed.wall_p95_s).toBe(200);
    // 2 heads x 3 workflows = 6 runs is still insufficient_samples (<5 PR heads)
    const twoHeadRuns = multiWfRuns.slice(0, 4);
    const twoHeadRes = analyzeRepoSpeed({
      repo: 'acme/app', repoRoot: null, visibility: 'public',
      windowStart: isoAt(bMs - 86_400_000, 0), windowEnd: isoAt(bMs, 0),
      samplingBasis: 'focused_pr', workflows: [lintWf, testsWf], phase1Runs: twoHeadRuns, selectedRuns: twoHeadRuns, jobsByRunAttempt: multiWfJobs, thresholds: DEFAULT_THRESHOLDS,
    });
    expect(twoHeadRes.speed.status).toBe('insufficient_samples');

    // 2. Pending/in-progress workflow on a rolling head disqualifies it from effective_commit_to_green_p95_s
    const pendingPhase1: HistoryRun[] = [
      makeRun({ id: 7100, workflowId: 1, workflowPath: lintWf.file, headSha: 'rolling-sha', baseMs: bMs - 60_000, elapsedS: 20, conclusion: 'success' }),
      { ...makeRun({ id: 7101, workflowId: 2, workflowPath: testsWf.file, headSha: 'rolling-sha', baseMs: bMs - 60_000, elapsedS: 0, conclusion: null }), status: 'in_progress' },
    ];
    const pendingRes = analyzeRepoSpeed({
      repo: 'acme/app', repoRoot: null, visibility: 'public',
      windowStart: isoAt(bMs - 86_400_000, 0), windowEnd: isoAt(bMs, 0),
      samplingBasis: 'focused_pr', workflows: [lintWf, testsWf], phase1Runs: pendingPhase1, selectedRuns: [], jobsByRunAttempt: new Map(), thresholds: DEFAULT_THRESHOLDS,
    });
    expect(pendingRes.speed.effective_commit_to_green_p95_s).toBeNull();
    // And completedOnlyList (run mode) marks commit-to-green unavailable (null) when pending runs were not listed
    const compOnlyRes = analyzeRepoSpeed({
      repo: 'acme/app', repoRoot: null, visibility: 'public',
      windowStart: isoAt(bMs - 86_400_000, 0), windowEnd: isoAt(bMs, 0),
      samplingBasis: 'opportunistic_run_sample', workflows: [lintWf], phase1Runs: [pendingPhase1[0]!], selectedRuns: [], jobsByRunAttempt: new Map(), thresholds: DEFAULT_THRESHOLDS, completedOnlyList: true,
    });
    expect(compOnlyRes.speed.effective_commit_to_green_p95_s).toBeNull();

    // 3. Advisory / continue-on-error job explicitly listed in required terminal's needs stays in gatingIds (standalone advisory stays excluded)
    const advNeedsWf = parseWorkflowYaml('.github/workflows/adv.yml', [
      'name: Adv', 'on: pull_request', 'jobs:',
      '  lint: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo l }] }',
      '  advisory_scan: { runs-on: ubuntu-24.04, continue-on-error: true, timeout-minutes: 10, steps: [{ run: echo scan }] }',
      '  telemetry: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo tel }] }',
      '  gate: { runs-on: ubuntu-24.04, timeout-minutes: 5, needs: [lint, advisory_scan], steps: [{ run: echo g }] }',
    ].join('\n'));
    const advGate = identifyGatingYamlJobIds(advNeedsWf);
    expect(advGate.gatingIds.has('advisory_scan')).toBe(true);
    expect(advGate.gatingIds.has('lint')).toBe(true);
    expect(advGate.gatingIds.has('gate')).toBe(true);
    expect(advGate.gatingIds.has('telemetry')).toBe(false);

    // 4. Unsharded long pole severity follows the measured critical path on a verified workflow: a parallel 300s job beside a 600s job is never on it (capped at medium)
    const parYaml = [
      'name: Par', 'on: pull_request', 'jobs:',
      '  fast_300: { runs-on: ubuntu-24.04, timeout-minutes: 20, steps: [{ run: echo a }] }',
      '  slow_600: { runs-on: ubuntu-24.04, timeout-minutes: 20, steps: [{ run: echo b }] }',
    ].join('\n');
    const parWf = parseWorkflowYaml('.github/workflows/par.yml', parYaml);
    const { repoRoot: parRoot, headShas: parHeads } = commitWorkflowRepo('.github/workflows/par.yml', parYaml);
    const parRuns = Array.from({ length: 6 }, (_, i) => makeRun({ id: 7200 + i, workflowPath: parWf.file, headSha: parHeads[i]!, baseMs: bMs - i * 3600_000, elapsedS: 600 }));
    const parJobs = new Map<string, HistoryJob[]>();
    for (const r of parRuns) {
      const rb = Date.parse(r.created_at);
      parJobs.set(`${r.id}:1`, [
        makeJob({ id: r.id * 10 + 1, runId: r.id, name: 'fast_300', baseMs: rb, startOffsetS: 0, endOffsetS: 300 }),
        makeJob({ id: r.id * 10 + 2, runId: r.id, name: 'slow_600', baseMs: rb, startOffsetS: 0, endOffsetS: 600 }),
      ]);
    }
    const parInput = {
      repo: 'acme/app', visibility: 'public' as const,
      windowStart: isoAt(bMs - 86_400_000, 0), windowEnd: isoAt(bMs, 0),
      samplingBasis: 'focused_pr' as const, workflows: [parWf], phase1Runs: parRuns, selectedRuns: parRuns, jobsByRunAttempt: parJobs, thresholds: DEFAULT_THRESHOLDS,
    };
    const parRes = analyzeRepoSpeed({ ...parInput, repoRoot: parRoot });
    const f300 = parRes.findings.find((f) => f.id === 'CI-13' && f.key_path === 'jobs.fast_300');
    const f600 = parRes.findings.find((f) => f.id === 'CI-13' && f.key_path === 'jobs.slow_600');
    // The 300s job finishes long before the PR does: it stays medium. The 600s job is the measured critical path: high.
    expect(f300).toBeDefined();
    expect(f300!.severity).toBe('medium');
    expect(f300!.evidence).toContain('on the measured critical path in 0 of those runs');
    expect(f600?.severity).toBe('high');
    expect(f600?.evidence).toContain('on the measured critical path in 6 of those runs');
    expect('savings_wall_s' in f300! || 'savings_wall_s' in f600!).toBe(false);
    // Without a workflow file verified at the run revision the job order is unknown: the finding stays, never high.
    const parUnverified = analyzeRepoSpeed({ ...parInput, repoRoot: null });
    const u600 = parUnverified.findings.find((f) => f.id === 'CI-13' && f.key_path === 'jobs.slow_600');
    expect(u600).toBeDefined();
    expect(u600!.severity).toBe('medium');
    expect(u600!.evidence).toContain('on the measured critical path in 0 of those runs');
    expect(parUnverified.speed.bottlenecks.find((b) => b.job === 'slow_600')?.on_critical_path).toBe(false);

    // 5. Static CI-14 suppression requires min_speed_samples distinct runIds (1 run with 10 fast matrix legs must NOT suppress)
    const matCi14Wf = parseWorkflowYaml('.github/workflows/mat14.yml', [
      'name: Mat14', 'on: pull_request', 'jobs:',
      '  build: { runs-on: ubuntu-24.04, timeout-minutes: 10, strategy: { matrix: { leg: [1,2,3,4,5,6,7,8,9,10] } }, steps: [{ run: npm ci }] }',
    ].join('\n'));
    const oneMatRun = [makeRun({ id: 7300, workflowPath: matCi14Wf.file, headSha: 'm14-0', baseMs: bMs, elapsedS: 10 })];
    const oneMatJobs = new Map<string, HistoryJob[]>([['7300:1', Array.from({ length: 10 }, (_, idx) => makeJob({
      id: 73000 + idx, runId: 7300, name: `build (${idx + 1})`, baseMs: bMs, startOffsetS: 0, endOffsetS: 10,
      steps: [{ number: 1, name: 'Run npm ci', startOffsetS: 0, endOffsetS: 5 }],
    }))]]);
    const matCi14Res = analyzeRepoSpeed({
      repo: 'acme/app', repoRoot: null, visibility: 'public',
      windowStart: isoAt(bMs - 86_400_000, 0), windowEnd: isoAt(bMs, 0),
      samplingBasis: 'focused_pr', workflows: [matCi14Wf], phase1Runs: oneMatRun, selectedRuns: oneMatRun, jobsByRunAttempt: oneMatJobs, thresholds: DEFAULT_THRESHOLDS,
    });
    expect(matCi14Res.suppressedStaticCi14Keys.size).toBe(0);

    // 6. run mode opportunistic speed honors config.speed.ignore_workflows
    const ignDir = makeDir('ci-run-ignore-wf-');
    writeFiles(ignDir, {
      '.gstack/ci-audit.json': JSON.stringify({ schema_version: 1, speed: { ignore_workflows: ['ignored.yml'] } }),
      '.github/workflows/ignored.yml': 'name: Ignored\non: pull_request\njobs:\n  huge: { runs-on: ubuntu-24.04, timeout-minutes: 20, steps: [{ run: echo x }] }\n',
      '.github/workflows/main.yml': 'name: Main\non: pull_request\njobs:\n  ok: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo y }] }\n',
    });
    const ignTransport: HistoryTransport = {
      async getJson(reqPath: string): Promise<TransportResponse> {
        if (reqPath === 'repos/acme/ign') return { status: 200, headers: {}, data: { private: false, visibility: 'public', default_branch: 'main' } };
        if (reqPath.startsWith('repos/acme/ign/actions/workflows') && !reqPath.includes('/runs')) {
          return { status: 200, headers: {}, data: { workflows: [{ id: 1, name: 'Ignored', path: '.github/workflows/ignored.yml', state: 'active' }, { id: 2, name: 'Main', path: '.github/workflows/main.yml', state: 'active' }] } };
        }
        if (reqPath.startsWith('repos/acme/ign/actions/workflows/1/runs')) {
          return { status: 200, headers: {}, data: { total_count: 6, workflow_runs: Array.from({ length: 6 }, (_, i) => ({ id: 8000 + i, workflow_id: 1, path: '.github/workflows/ignored.yml', name: 'Ignored', head_sha: `ig${i}`, head_branch: 'f', event: 'pull_request', status: 'completed', conclusion: 'success', run_attempt: 1, created_at: isoAt(bMs - i * 3600_000, 0), run_started_at: isoAt(bMs - i * 3600_000, 0), updated_at: isoAt(bMs - i * 3600_000, 400), pull_requests: [] })) } };
        }
        if (reqPath.startsWith('repos/acme/ign/actions/workflows/2/runs')) {
          return { status: 200, headers: {}, data: { total_count: 6, workflow_runs: Array.from({ length: 6 }, (_, i) => ({ id: 8100 + i, workflow_id: 2, path: '.github/workflows/main.yml', name: 'Main', head_sha: `ig${i}`, head_branch: 'f', event: 'pull_request', status: 'completed', conclusion: 'success', run_attempt: 1, created_at: isoAt(bMs - i * 3600_000, 0), run_started_at: isoAt(bMs - i * 3600_000, 0), updated_at: isoAt(bMs - i * 3600_000, 30), pull_requests: [] })) } };
        }
        if (reqPath.includes('/jobs')) {
          const m = reqPath.match(/runs\/(\d+)\//);
          const rid = Number(m?.[1] ?? 0);
          const isIgn = rid >= 8000 && rid < 8100;
          return { status: 200, headers: {}, data: { jobs: [{ id: rid * 10, name: isIgn ? 'huge' : 'ok', status: 'completed', conclusion: 'success', created_at: isoAt(bMs, 0), started_at: isoAt(bMs, 0), completed_at: isoAt(bMs, isIgn ? 400 : 30), labels: ['ubuntu-24.04'], steps: [] }] } };
        }
        if (reqPath.includes('/pulls?')) return { status: 200, headers: {}, data: [] };
        if (reqPath.includes('/actions/caches')) return { status: 200, headers: {}, data: { actions_caches: [] } };
        if (reqPath.includes('/contents/')) return { status: 404, headers: {}, data: {} };
        return { status: 200, headers: {}, data: { workflow_runs: [] } };
      },
    };
    let ignRunOut = '';
    expect(await ciAuditMain(['run', '--root', ignDir, '--repo', 'acme/ign', '--today', '2026-11-11', '--no-cache', '--json'], {
      stdout: (s) => { ignRunOut += s; }, stderr: () => {}, cwd: () => ignDir, transport: ignTransport,
    })).toBe(0);
    const ignReport = JSON.parse(ignRunOut) as AuditReport;
    expect(ignReport.speed?.workflows_profiled).toEqual(['.github/workflows/main.yml']);
    expect(ignReport.speed?.wall_p50_s).toBe(30);
    expect(ignReport.findings.filter((f) => f.id === 'CI-13')).toEqual([]);

    // 7. isJobExcludedByPrIf handles OR expressions, negation, and pull_request_target triggers
    expect(isJobExcludedByPrIf("github.event_name == 'push' || github.base_ref == 'main'")).toBe(false);
    expect(isJobExcludedByPrIf("!(github.event_name == 'push')")).toBe(false);
    expect(isJobExcludedByPrIf("github.event_name == 'push' || github.event_name == 'workflow_dispatch'")).toBe(true);
    expect(isJobExcludedByPrIf("github.event_name != 'pull_request'", { pull_request_target: {} })).toBe(false);
    expect(isJobExcludedByPrIf("github.event_name != 'pull_request'", { pull_request: {} })).toBe(true);

    // 8. speed --remote infers owner/repo from git origin and uses Contents API (never exits 2)
    const remDir = makeDir('ci-speed-remote-origin-');
    expect(gitRun(remDir, ['init', '-b', 'main']).status).toBe(0);
    expect(gitRun(remDir, ['remote', 'add', 'origin', 'https://github.com/acme/rem.git']).status).toBe(0);
    const remYaml = 'name: CI\non: pull_request\njobs:\n  j: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo 1 }] }\n';
    let sawRemoteStatusParam = false;
    const remTransport: HistoryTransport = {
      async getJson(reqPath: string): Promise<TransportResponse> {
        if (reqPath.includes('status=completed')) sawRemoteStatusParam = true;
        if (reqPath === 'repos/acme/rem') return { status: 200, headers: {}, data: { private: false, visibility: 'public', default_branch: 'main' } };
        if (reqPath.startsWith('repos/acme/rem/contents/.github/workflows?')) return { status: 200, headers: {}, data: [{ type: 'file', name: 'ci.yml', path: '.github/workflows/ci.yml', size: remYaml.length }] };
        if (reqPath.startsWith('repos/acme/rem/contents/.github/workflows/ci.yml?')) return { status: 200, headers: {}, data: { type: 'file', encoding: 'base64', content: Buffer.from(remYaml).toString('base64') } };
        if (reqPath.startsWith('repos/acme/rem/actions/workflows?')) return { status: 200, headers: {}, data: { workflows: [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }] } };
        if (reqPath.startsWith('repos/acme/rem/actions/runs?')) {
          return { status: 200, headers: {}, data: { workflow_runs: [{ id: 9001, workflow_id: 1, path: '.github/workflows/ci.yml', name: 'CI', head_sha: 'rem1', head_branch: 'f', event: 'pull_request', status: 'completed', conclusion: 'success', run_attempt: 1, created_at: isoAt(bMs - 1000, 0), run_started_at: isoAt(bMs - 1000, 0), updated_at: isoAt(bMs - 1000, 20), pull_requests: [] }] } };
        }
        if (reqPath.includes('/attempts/1/jobs')) return { status: 200, headers: {}, data: { jobs: [{ id: 90010, name: 'j', status: 'completed', conclusion: 'success', created_at: isoAt(bMs - 1000, 0), started_at: isoAt(bMs - 1000, 0), completed_at: isoAt(bMs - 1000, 20), labels: ['ubuntu-24.04'], steps: [] }] } };
        return { status: 200, headers: {}, data: { workflow_runs: [] } };
      },
    };
    let remOut = '';
    expect(await ciAuditMain(['speed', '--root', remDir, '--remote', '--no-cache', '--json'], {
      stdout: (s) => { remOut += s; }, stderr: () => {}, cwd: () => remDir, transport: remTransport, nowMs: () => bMs,
    })).toBe(0);
    const remRep = JSON.parse(remOut) as AuditReport;
    expect(remRep.speed?.repo).toBe('acme/rem');
    expect(remRep.speed?.api_calls?.remote_workflows).toBeGreaterThan(0);
    expect(sawRemoteStatusParam).toBe(false);

    // 9. Queue-wait copy when p95 > threshold with <5 heads does NOT print '<=' or 'within threshold'
    const qwRuns = Array.from({ length: 4 }, (_, i) => makeRun({ id: 7400 + i, workflowPath: lintWf.file, headSha: `qw-${i}`, baseMs: bMs - i * 3600_000, elapsedS: 80 }));
    const qwJobs = new Map<string, HistoryJob[]>();
    for (const r of qwRuns) {
      const rb = Date.parse(r.created_at);
      qwJobs.set(`${r.id}:1`, [makeJob({ id: r.id * 10, runId: r.id, name: 'lint', baseMs: rb, createdOffsetS: 0, startOffsetS: 60, endOffsetS: 80 })]);
    }
    const qwRes = analyzeRepoSpeed({
      repo: 'acme/app', repoRoot: null, visibility: 'public',
      windowStart: isoAt(bMs - 86_400_000, 0), windowEnd: isoAt(bMs, 0),
      samplingBasis: 'focused_pr', workflows: [lintWf], phase1Runs: qwRuns, selectedRuns: qwRuns, jobsByRunAttempt: qwJobs, thresholds: { ...DEFAULT_THRESHOLDS, queue_wait_p95_max_s: 10 },
    });
    expect(qwRes.speed.queue_wait.elevated).toBe(false);
    expect(qwRes.speed.queue_wait.note).not.toContain('<=');
    expect(qwRes.speed.queue_wait.note).toContain('requires >=5 distinct heads');

    // 10. Unscoped waiver fallback never waives already repo-scoped runtime checks (CI-07), while still matching newly scoped CI-13
    const rtFinding = { id: 'CI-07', fingerprint: 'CI-07:a/b:.github/workflows/ci.yml:failed-cancel-waste', severity: 'high', status: 'open', category: 'failed-waste', title: 't', file: '.github/workflows/ci.yml', evidence: 'e', recommendation: 'r' } as Finding;
    const spFinding = { id: 'CI-13', fingerprint: 'CI-13:a/b:.github/workflows/ci.yml:unsharded:unit', severity: 'medium', status: 'open', category: 'unsharded-long-pole', title: 't', file: '.github/workflows/ci.yml', evidence: 'e', recommendation: 'r' } as Finding;
    const wRes = applyWaivers([rtFinding, spFinding], {
      schema_version: 1,
      waivers: [
        { fingerprint: 'CI-07:.github/workflows/ci.yml:failed-cancel-waste', reason: 'x', expires: '2099-01-01', approved_by: 'm' },
        { fingerprint: 'CI-13:.github/workflows/ci.yml:unsharded:unit', reason: 'y', expires: '2099-01-01', approved_by: 'm' },
      ],
    }, '2026-12-08');
    expect(wRes.active.map((f) => f.id)).toEqual(['CI-07']);
    expect(wRes.waived.map((f) => f.id)).toEqual(['CI-13']);

    // 11. Prototype-property needs (toString / constructor) never crash CI-12 or identifyGatingYamlJobIds
    const protoWf = parseWorkflowYaml('.github/workflows/proto.yml', [
      'name: Proto', 'on: pull_request', 'jobs:',
      '  lint: { runs-on: ubuntu-24.04, timeout-minutes: 10, needs: [toString, constructor], steps: [{ run: npm run lint }] }',
    ].join('\n'));
    expect(() => runCi12Static({ repoRoot: remDir, workflows: [protoWf], scriptFiles: [], repoVisibility: 'public', thresholds: DEFAULT_THRESHOLDS, todayIsoDate: '2026-12-08' })).not.toThrow();
    expect(() => identifyGatingYamlJobIds(protoWf)).not.toThrow();

    // 12. Post-waiver CI-14 check summary drops to pass / 0 when the only CI-14 finding is waived
    const wCi14Dir = makeDir('ci-speed-waived-ci14-');
    expect(gitRun(wCi14Dir, ['init', '-b', 'main']).status).toBe(0);
    expect(gitRun(wCi14Dir, ['remote', 'add', 'origin', 'https://github.com/acme/rem.git']).status).toBe(0);
    const ci14Yaml = 'name: CI\non: pull_request\njobs:\n  j: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: npm ci }] }\n';
    writeFiles(wCi14Dir, { '.github/workflows/ci.yml': ci14Yaml });
    const staticCi14Fp = runStaticAudit({ repoRoot: wCi14Dir, todayIsoDate: '2026-12-08' }).report.findings.find((f) => f.id === 'CI-14')!.fingerprint;
    writeFiles(wCi14Dir, {
      '.gstack/ci-audit.json': JSON.stringify({ schema_version: 1, waivers: [{ fingerprint: staticCi14Fp, reason: 'ok', expires: '2099-01-01', approved_by: 'm' }] }),
    });
    let wCi14Out = '';
    expect(await ciAuditMain(['speed', '--root', wCi14Dir, '--repo', 'acme/rem', '--no-cache', '--json'], {
      stdout: (s) => { wCi14Out += s; }, stderr: () => {}, cwd: () => wCi14Dir, transport: remTransport, nowMs: () => bMs,
    })).toBe(0);
    const wCi14Check = (JSON.parse(wCi14Out) as AuditReport).checks.find((c) => c.id === 'CI-14');
    expect(wCi14Check?.status).toBe('pass');
    expect(wCi14Check?.findings_count).toBe(0);

    // 13. sanitizeReportForPublic neutralizes Markdown links/images inside finding title & evidence
    const pubRep = sanitizeReportForPublic({
      schema_version: 1, mode: 'speed', status: 'findings', coverage: 'exact', rates_as_of: '2026-11-01', generated_at: '2026-11-10T00:00:00Z',
      repo_root: '/tmp/x', config_source: 'none', workflows_discovered: 1, workflows_parsed: 1, workflows_failed: [],
      checks: [], waived_findings: [], expired_waivers: [], counts: { critical: 0, high: 0, medium: 1, low: 0, info: 0, waived: 0, expired_waivers: 0, unverified: 0 },
      findings: [{ id: 'CI-13', fingerprint: 'CI-13:w:x', severity: 'medium', status: 'open', category: 'shard-skew', title: 'Job [click](https://evil.test) ![img](https://evil.test/a.png)', file: 'w', evidence: 'See [link](https://evil.test)', recommendation: 'Fix' }],
    });
    expect(pubRep.findings[0]!.title).not.toContain('[click](');
    expect(pubRep.findings[0]!.title).not.toContain('![img](');
    expect(pubRep.findings[0]!.evidence).not.toContain('[link](');
  });
});

describe('Suite E: root-cause hardening regressions', () => {
  const eMs = Date.parse('2026-12-08T10:00:00Z');

  function commitWorkflows(files: Record<string, string>): { repoRoot: string; headSha: string; headShas: string[] } {
    const repoRoot = makeDir('ci-speed-e-wf-');
    expect(gitRun(repoRoot, ['init', '-b', 'main']).status).toBe(0);
    expect(gitRun(repoRoot, ['config', 'user.email', 'test@example.com']).status).toBe(0);
    expect(gitRun(repoRoot, ['config', 'user.name', 'Test']).status).toBe(0);
    writeFiles(repoRoot, files);
    expect(gitRun(repoRoot, ['add', '.']).status).toBe(0);
    expect(gitRun(repoRoot, ['commit', '-m', 'seed workflows']).status).toBe(0);
    const headSha = gitRun(repoRoot, ['rev-parse', 'HEAD']).stdout.trim();
    // Six distinct commits carrying the same workflow bytes: the sample floor counts commits, not runs.
    const headShas = [headSha];
    for (let i = 1; i < 6; i++) {
      expect(gitRun(repoRoot, ['commit', '--allow-empty', '-m', `empty ${i}`]).status).toBe(0);
      headShas.push(gitRun(repoRoot, ['rev-parse', 'HEAD']).stdout.trim());
    }
    return { repoRoot, headSha, headShas };
  }

  function analyze(workflows: ReturnType<typeof parseWorkflowYaml>[], runs: HistoryRun[], jobs: Map<string, HistoryJob[]>, repoRoot: string | null) {
    return analyzeRepoSpeed({
      repo: 'acme/app', repoRoot, visibility: 'public',
      windowStart: isoAt(eMs - 7 * 86_400_000, 0), windowEnd: isoAt(eMs, 0),
      samplingBasis: 'focused_pr', workflows, phase1Runs: runs, selectedRuns: runs, jobsByRunAttempt: jobs, thresholds: DEFAULT_THRESHOLDS,
    });
  }

  test('setup_step_patterns are literal matchers: every regex family is rejected and matching never backtracks', () => {
    const dir = makeDir('ci-speed-e-pat-');
    const started = performance.now();
    for (const bad of ['((a|a))+$', '(a|a)+$', '(a|b|ab)*c', '(?:a+)+', '  (a+)+$  ', '(.*a){12}', '^(([a-z])+.)+[A-Z]$', 'a.*b', '*', '^*$']) {
      writeFiles(dir, { '.gstack/ci-audit.json': JSON.stringify({ schema_version: 1, speed: { setup_step_patterns: [bad] } }) });
      expect(() => loadWorktreeConfig(dir)).toThrow(/not regular expressions/i);
      expect(compileSetupStepPattern(bad)).toBeNull();
    }
    // Trimmed before validation, and stored trimmed.
    writeFiles(dir, { '.gstack/ci-audit.json': JSON.stringify({ schema_version: 1, speed: { setup_step_patterns: ['  ^Hydrate * toolchain$  '] } }) });
    expect(loadWorktreeConfig(dir).config?.speed?.setup_step_patterns).toEqual(['^Hydrate * toolchain$']);

    const anchored = compileSetupStepPattern('^Hydrate * toolchain$')!;
    expect(anchored.test('hydrate CUSTOM toolchain')).toBe(true);
    expect(anchored.test('Hydrate custom toolchain now')).toBe(false);
    expect(anchored.test('Re-Hydrate custom toolchain')).toBe(false);
    expect(compileSetupStepPattern('toolchain')!.test('Hydrate custom toolchain now')).toBe(true);
    expect(compileSetupStepPattern('^Install v1.2$')!.test('Install v1x2')).toBe(false);
    expect(compileSetupStepPattern('^Install v1.2$')!.test('install V1.2')).toBe(true);
    expect(compileSetupStepPattern('^a*b*a$')!.test('aba')).toBe(true);
    expect(compileSetupStepPattern('^a*a$')!.test('a')).toBe(false);
    // The classic catastrophic input for a backtracking engine is one linear scan here.
    expect(compileSetupStepPattern('a*a*a*a*a*a*a*a*b')!.test('a'.repeat(200_000))).toBe(false);
    expect(performance.now() - started).toBeLessThan(2000);

    // A user pattern outranks the built-in "build/test means running" rule.
    const mine = [compileSetupStepPattern('^Build custom toolchain$')!];
    expect(classifyStepBucket('Build custom toolchain')).toBe('running');
    expect(classifyStepBucket('Build custom toolchain', undefined, mine)).toBe('setup');
  });

  test('snapshot marker survives HTML comment delimiters in a job name without losing the rolling history', () => {
    const snaps = ['2026-11-29', '2026-12-06'].map((week_end) => ({
      schema_version: 1 as const, week_end, window_days: 7, repos: ['org/demo'], total_minutes: 120, estimated_usd: 1,
      cost_basis: 'estimated_minutes_only' as const, ci95_half_width_minutes: 0, coverage: 'exact' as const, runs_count: 10,
      pr_long_pole_job: 'build --> <!-- evil --!> end',
    }));
    for (const publicSafe of [false, true]) {
      const marker = formatSnapshotMarker(snaps, { publicSafe });
      expect(marker.slice('<!--'.length, -'-->'.length)).not.toMatch(/[<>]/);
      const back = extractSnapshotsFromText(`<!-- gstack-ci-audit:weekly -->\n# Report\n${marker}\ntrailing text\n`);
      expect(back.map((b) => b.week_end)).toEqual(['2026-11-29', '2026-12-06']);
      if (!publicSafe) expect(back[0]!.pr_long_pole_job).toBe('build --> <!-- evil --!> end');
    }
  });

  test('runtime CI-14 reports measured cache-step durations per distinct run, and never infers hits, misses or a net-negative verdict', () => {
    const wf = parseWorkflowYaml('.github/workflows/ci.yml', [
      'name: CI', 'on: pull_request', 'jobs:',
      '  e2e: { runs-on: ubuntu-24.04, timeout-minutes: 20, steps: [{ run: echo e2e }] }',
      '  mat:',
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 20',
      '    strategy: { matrix: { v: [a, b, c] } }',
      '    steps: [{ run: echo mat }]',
    ].join('\n'));
    const runs: HistoryRun[] = [];
    const jobs = new Map<string, HistoryJob[]>();
    for (let i = 0; i < 7; i++) {
      const b = eMs - i * 3600_000;
      const id = 8100 + i;
      runs.push(makeRun({ id, workflowPath: wf.file, headSha: `e3-${i}`, baseMs: b, elapsedS: 300 }));
      const browserMiss = i < 3;
      const matMiss = i === 0;
      jobs.set(`${id}:1`, [
        // A healthy browser cache: a 15s restore replaces a 170s download that sits in a "running" step, so install_s is 0 either way.
        makeJob({
          id: id * 100, runId: id, name: 'e2e', baseMs: b, startOffsetS: 0, endOffsetS: browserMiss ? 291 : 115,
          steps: browserMiss
            ? [
                { number: 1, name: 'Cache Playwright browsers', startOffsetS: 0, endOffsetS: 1 },
                { number: 2, name: 'Download Playwright browsers', startOffsetS: 1, endOffsetS: 171 },
                { number: 3, name: 'Run e2e tests', startOffsetS: 171, endOffsetS: 271 },
                { number: 4, name: 'Post Cache Playwright browsers', startOffsetS: 271, endOffsetS: 291 },
              ]
            : [
                { number: 1, name: 'Cache Playwright browsers', startOffsetS: 0, endOffsetS: 15 },
                { number: 2, name: 'Run e2e tests', startOffsetS: 15, endOffsetS: 115 },
              ],
        }),
        // One miss run with three matrix legs is one cold sample, not three.
        ...['a', 'b', 'c'].map((v, k) => makeJob({
          id: id * 100 + 1 + k, runId: id, name: `mat (${v})`, baseMs: b, startOffsetS: 0, endOffsetS: matMiss ? 71 : 100,
          steps: matMiss
            ? [
                { number: 1, name: 'Cache deps', startOffsetS: 0, endOffsetS: 1 },
                { number: 2, name: 'npm ci', startOffsetS: 1, endOffsetS: 11 },
                { number: 3, name: 'Run tests', startOffsetS: 11, endOffsetS: 51 },
                { number: 4, name: 'Post Cache deps', startOffsetS: 51, endOffsetS: 71 },
              ]
            : [
                { number: 1, name: 'Cache deps', startOffsetS: 0, endOffsetS: 60 },
                { number: 2, name: 'Run tests', startOffsetS: 60, endOffsetS: 100 },
              ],
        })),
      ]);
    }
    const res = analyze([wf], runs, jobs, null);
    const ci14 = res.findings.filter((f) => f.id === 'CI-14');
    // Step timings cannot show a hit or a miss, so nothing in the output claims one.
    expect(ci14.filter((f) => f.category === 'cache-net-negative')).toEqual([]);
    expect(JSON.stringify({ findings: res.findings, speed: res.speed })).not.toMatch(/hit_rate|cold_evidence|net-negative|cache-hit|cache-miss|hit runs|miss runs/);
    // The browser cache is a measured-duration lead, and only ever an advisory candidate.
    const browserLead = res.speed.cache_leads.find((l) => l.job === 'e2e');
    expect([browserLead?.cache_p50_s, browserLead?.save_p50_s]).toEqual([15, 20]);
    expect(browserLead?.note).toContain('cannot tell whether the cache pays for itself');
    expect(ci14.filter((f) => (f.key_path ?? '') === 'jobs.e2e').map((f) => f.status)).toEqual(['candidate']);
    // Three matrix legs of one run are one observation, not three.
    const matFinding = ci14.find((f) => (f.key_path ?? '') === 'jobs.mat');
    expect(matFinding?.status).toBe('candidate');
    expect(matFinding?.evidence).toContain('Restore p50 60s across 7 PR runs');
  });

  test('"Post <cache step>" teardowns are cache saves under any step name, and feed the save-tax check', () => {
    expect(classifyStepBucket('Post Restore npm cache')).toBe('cache_save');
    expect(classifyStepBucket('Post Build cache')).toBe('cache_save');
    expect(classifyStepBucket('Post Cache cargo')).toBe('cache_save');
    expect(classifyStepBucket('Post Run actions/cache@v4')).toBe('cache_save');
    expect(classifyStepBucket('Post Warm compiler output', { index: 0, stableId: 's0', name: 'Warm compiler output', uses: 'actions/cache@v4' })).toBe('cache_save');
    expect(classifyStepBucket('Post Run actions/checkout@v4')).toBe('checkout');
    expect(classifyStepBucket('Post Set up Node', { index: 0, stableId: 's0', name: 'Set up Node', uses: 'actions/setup-node@v4' })).toBe('setup');
    // A step the author named "Post ..." is a normal step, and a cache restore is still a restore.
    expect(classifyStepBucket('Post build cache stats', { index: 0, stableId: 's0', name: 'Post build cache stats', run: 'curl -d @m.json https://metrics.test' })).toBe('running');
    expect(classifyStepBucket('Restore npm cache')).toBe('cache_restore');

    const wf = parseWorkflowYaml('.github/workflows/ci.yml', [
      'name: CI', 'on: pull_request', 'jobs:',
      '  unit:',
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 20',
      '    steps:',
      '      - name: Build cache',
      '        uses: actions/cache@v4',
      '        with: { path: .build, key: build }',
      '      - run: echo unit',
    ].join('\n'));
    const runs: HistoryRun[] = [];
    const jobs = new Map<string, HistoryJob[]>();
    for (let i = 0; i < 6; i++) {
      const b = eMs - i * 3600_000;
      const id = 8200 + i;
      runs.push(makeRun({ id, workflowPath: wf.file, headSha: `e4-${i}`, baseMs: b, elapsedS: 60 }));
      jobs.set(`${id}:1`, [makeJob({
        id: id * 10, runId: id, name: 'unit', baseMs: b, startOffsetS: 0, endOffsetS: 60,
        steps: [
          { number: 1, name: 'Build cache', startOffsetS: 0, endOffsetS: 3 },
          { number: 2, name: 'Run echo unit', startOffsetS: 3, endOffsetS: 40 },
          { number: 3, name: 'Post Build cache', startOffsetS: 40, endOffsetS: 60 },
        ],
      })]);
    }
    const tax = analyze([wf], runs, jobs, null).findings.find((f) => f.category === 'cache-save-tax');
    expect(tax?.status).toBe('open');
    expect(tax?.title).toContain('takes 20s on 100% of PR runs');
    expect(tax && 'savings_wall_s' in tax).toBe(false);
  });

  test('check summaries for CI-13 and CI-14 are recounted from the final active findings', () => {
    const finding = (id: 'CI-13' | 'CI-14', status: Finding['status']): Finding => ({
      id, fingerprint: `${id}:x:${status}`, severity: 'medium', status, category: 'c', title: 't', file: 'w', evidence: 'e', recommendation: 'r',
    });
    const before: CheckSummary[] = [
      { id: 'CI-14', status: 'not_applicable', findings_count: 0, note: 'No PR-gating non-fast dependency install steps found.' },
      { id: 'CI-13', status: 'findings', findings_count: 2 },
      { id: 'CI-11', status: 'findings', findings_count: 3 },
    ];
    const after = summarizeChecks(before, [finding('CI-14', 'open'), finding('CI-14', 'candidate')]);
    expect(after.map((c) => c.id)).toEqual(['CI-11', 'CI-13', 'CI-14']);
    expect(after.find((c) => c.id === 'CI-14')).toMatchObject({ status: 'findings', findings_count: 1 });
    // Every CI-13 finding was suppressed or waived: the row may not keep claiming findings.
    expect(after.find((c) => c.id === 'CI-13')).toMatchObject({ status: 'pass', findings_count: 0 });
    expect(after.find((c) => c.id === 'CI-11')).toMatchObject({ status: 'findings', findings_count: 3 });
    // A runtime-only finding with no summary row still gets one; an unverified row stays unverified at zero.
    expect(summarizeChecks([], [finding('CI-13', 'open')])).toEqual([{ id: 'CI-13', status: 'findings', findings_count: 1 }]);
    expect(summarizeChecks([{ id: 'CI-13', status: 'unverified', findings_count: 0, note: 'n' }], [])[0]).toMatchObject({ status: 'unverified', findings_count: 0, note: 'n' });
  });

  test('shard skew follows the exact participating jobs, and the critical path is measured across the whole head wave', () => {
    // (a) YAML job id "e2e" differs from the displayed "E2E Tests (n)"; beside a longer parallel job the shards are off the critical path.
    const skewYaml = [
      'name: CI', 'on: pull_request', 'jobs:',
      '  e2e:',
      '    name: E2E Tests (${{ matrix.shard }})',
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 20',
      '    strategy: { matrix: { shard: [1, 2] } }',
      '    steps: [{ run: echo e2e }]',
      '  build: { runs-on: ubuntu-24.04, timeout-minutes: 20, steps: [{ run: echo build }] }',
    ].join('\n');
    const skewWf = parseWorkflowYaml('.github/workflows/ci.yml', skewYaml);
    const skewRepo = commitWorkflows({ '.github/workflows/ci.yml': skewYaml });
    const mkSkew = (buildS: number, idBase: number) => {
      const runs: HistoryRun[] = [];
      const jobs = new Map<string, HistoryJob[]>();
      for (let i = 0; i < 6; i++) {
        const b = eMs - i * 3600_000;
        const id = idBase + i;
        runs.push(makeRun({ id, workflowPath: skewWf.file, headSha: skewRepo.headShas[i]!, baseMs: b, elapsedS: Math.max(buildS, 120) }));
        jobs.set(`${id}:1`, [
          makeJob({ id: id * 10 + 1, runId: id, name: 'E2E Tests (1)', baseMs: b, startOffsetS: 0, endOffsetS: 120 }),
          makeJob({ id: id * 10 + 2, runId: id, name: 'E2E Tests (2)', baseMs: b, startOffsetS: 0, endOffsetS: 60 }),
          makeJob({ id: id * 10 + 3, runId: id, name: 'build', baseMs: b, startOffsetS: 0, endOffsetS: buildS }),
        ]);
      }
      return analyze([skewWf], runs, jobs, skewRepo.repoRoot);
    };
    const hidden = mkSkew(300, 8300);
    const hiddenSkew = hidden.findings.find((f) => f.category === 'shard-skew');
    expect(hiddenSkew).toBeDefined();
    expect('savings_wall_s' in hiddenSkew!).toBe(false);
    expect(hidden.speed.bottlenecks.find((b) => b.job === 'e2e')?.critical_path_share_pct).toBe(0);
    const critical = mkSkew(30, 8400);
    const criticalSkew = critical.findings.find((f) => f.category === 'shard-skew');
    expect(criticalSkew).toBeDefined();
    expect('savings_wall_s' in criticalSkew!).toBe(false);
    const e2eRow = critical.speed.bottlenecks.find((b) => b.job === 'e2e');
    expect(e2eRow?.lever).toContain('rebalance 2 shards');
    expect(e2eRow?.check_id).toBe('CI-13');
    expect(e2eRow?.critical_path_share_pct).toBe(100);

    // (b) Two workflows run on every PR head: the PR waits for the 600s one, so only its job is on the critical path.
    const unitYaml = 'name: Unit\non: pull_request\njobs:\n  unit: { runs-on: ubuntu-24.04, timeout-minutes: 20, steps: [{ run: echo unit }] }\n';
    const integYaml = 'name: Integ\non: pull_request\njobs:\n  integ: { runs-on: ubuntu-24.04, timeout-minutes: 20, steps: [{ run: echo integ }] }\n';
    const waveRepo = commitWorkflows({ '.github/workflows/unit.yml': unitYaml, '.github/workflows/integ.yml': integYaml });
    const unitWf = parseWorkflowYaml('.github/workflows/unit.yml', unitYaml);
    const integWf = parseWorkflowYaml('.github/workflows/integ.yml', integYaml);
    const wRuns: HistoryRun[] = [];
    const wJobs = new Map<string, HistoryJob[]>();
    for (let i = 0; i < 6; i++) {
      const b = eMs - i * 3600_000;
      const u = 8500 + i * 2;
      const g = u + 1;
      wRuns.push(makeRun({ id: u, workflowId: 1, workflowPath: unitWf.file, name: 'Unit', headSha: waveRepo.headShas[i]!, baseMs: b, elapsedS: 300 }));
      wRuns.push(makeRun({ id: g, workflowId: 2, workflowPath: integWf.file, name: 'Integ', headSha: waveRepo.headShas[i]!, baseMs: b, elapsedS: 600 }));
      wJobs.set(`${u}:1`, [makeJob({ id: u * 10, runId: u, name: 'unit', baseMs: b, startOffsetS: 0, endOffsetS: 300 })]);
      wJobs.set(`${g}:1`, [makeJob({ id: g * 10, runId: g, name: 'integ', baseMs: b, startOffsetS: 0, endOffsetS: 600 })]);
    }
    const wave = analyze([unitWf, integWf], wRuns, wJobs, waveRepo.repoRoot);
    const unitFinding = wave.findings.find((f) => f.id === 'CI-13' && f.key_path === 'jobs.unit');
    const integFinding = wave.findings.find((f) => f.id === 'CI-13' && f.key_path === 'jobs.integ');
    expect(unitFinding).toBeDefined();
    expect(unitFinding!.severity).toBe('medium');
    expect(integFinding?.severity).toBe('high');
    expect('savings_wall_s' in unitFinding! || 'savings_wall_s' in integFinding!).toBe(false);
    const unitRow = wave.speed.bottlenecks.find((b) => b.job === 'unit');
    const integRow = wave.speed.bottlenecks.find((b) => b.job === 'integ');
    expect(unitRow?.critical_path_share_pct).toBe(0);
    expect(integRow?.critical_path_share_pct).toBe(100);
    expect(wave.speed.wall_p50_s).toBe(600);
    expect(wave.speed.long_pole_job).toBe('integ');

    // (c) Three heads across two workflows are three samples, not six: CI-13 stays unverified below min_speed_samples heads.
    const few = analyze([unitWf, integWf], wRuns.slice(0, 6), wJobs, waveRepo.repoRoot);
    expect(few.checks.find((c) => c.id === 'CI-13')?.status).toBe('unverified');
    expect(few.findings.filter((f) => f.id === 'CI-13')).toEqual([]);
  });

  test('non-shard matrix dimensions stay in the shard group identity', () => {
    expect(parseShardIdentityLinear('test (20, shard 1)')).toMatchObject({ group: 'test (20)', shardLabel: 'shard 1' });
    expect(parseShardIdentityLinear('test (ubuntu-24.04, 22, 2/4)')).toMatchObject({ group: 'test (ubuntu-24.04, 22)', shardLabel: '2/4' });
    expect(parseShardIdentityLinear('test (shard 1)')).toMatchObject({ group: 'test', shardLabel: 'shard 1' });

    const wf = parseWorkflowYaml('.github/workflows/ci.yml', [
      'name: CI', 'on: pull_request', 'jobs:',
      '  test:',
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 20',
      '    strategy: { matrix: { node: [20, 22], shard: [1, 2] } }',
      '    steps: [{ run: echo test }]',
    ].join('\n'));
    expect(parseShardIdentityLinear('test (20, 1)', wf.jobs.test)).toMatchObject({ group: 'test (20)', shardLabel: '1' });
    const runs: HistoryRun[] = [];
    const jobs = new Map<string, HistoryJob[]>();
    for (let i = 0; i < 6; i++) {
      const b = eMs - i * 3600_000;
      const id = 8600 + i;
      runs.push(makeRun({ id, workflowPath: wf.file, headSha: `e7-${i}`, baseMs: b, elapsedS: 100 }));
      jobs.set(`${id}:1`, [
        makeJob({ id: id * 10 + 1, runId: id, name: 'test (20, 1)', baseMs: b, startOffsetS: 0, endOffsetS: 20 }),
        makeJob({ id: id * 10 + 2, runId: id, name: 'test (20, 2)', baseMs: b, startOffsetS: 0, endOffsetS: 20 }),
        makeJob({ id: id * 10 + 3, runId: id, name: 'test (22, 1)', baseMs: b, startOffsetS: 0, endOffsetS: 100 }),
        makeJob({ id: id * 10 + 4, runId: id, name: 'test (22, 2)', baseMs: b, startOffsetS: 0, endOffsetS: 100 }),
      ]);
    }
    const res = analyze([wf], runs, jobs, null);
    expect(res.findings.filter((f) => f.category === 'shard-skew')).toEqual([]);
    expect(res.speed.shard_groups.map((g) => [g.group, g.shard_count, g.skew_ratio_p50]).sort()).toEqual([['test (20)', 2, 1], ['test (22)', 2, 1]]);
  });

  test('static CI-14 only accepts a cache that holds the installer\'s own dependencies', () => {
    const dir = makeDir('ci-speed-e-static14-');
    const job = (id: string, cacheStep: string) => [
      `  ${id}:`,
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 10',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '        with: { fetch-depth: 1 }',
      cacheStep,
      '      - run: npm ci',
    ].join('\n');
    writeFiles(dir, {
      '.github/workflows/pr.yml': [
        'name: PR', 'on: pull_request', 'jobs:',
        job('browsers-only', '      - uses: actions/cache@v4\n        with: { path: ~/.cache/ms-playwright, key: "pw-${{ hashFiles(\'package-lock.json\') }}" }'),
        job('rust-only', '      - uses: Swatinem/rust-cache@v2'),
        job('yarn-flag', '      - uses: actions/setup-node@v4\n        with: { node-version: 22, cache: yarn }'),
        job('npm-dir', '      - uses: actions/cache@v4\n        with: { path: ~/.npm, key: "npm-${{ hashFiles(\'package-lock.json\') }}" }'),
        job('npm-flag', '      - uses: actions/setup-node@v4\n        with: { node-version: 22, cache: npm }'),
        job('expr-path', '      - uses: actions/cache@v4\n        with: { path: "${{ steps.dir.outputs.dir }}", key: deps }'),
      ].join('\n'),
    });
    const flagged = runStaticAudit({ repoRoot: dir, noConfig: true, todayIsoDate: '2026-12-08' }).report.findings
      .filter((f) => f.id === 'CI-14' && f.category === 'cache-missing')
      .map((f) => f.key_path?.split('.')[1])
      .sort();
    expect(flagged).toEqual(['browsers-only', 'rust-only', 'yarn-flag']);
  });

  test('repo slugs with dot segments never reach a REST URL in speed or run mode', async () => {
    for (const bad of ['acme/..', 'acme/.', ' acme/.. ']) expect(() => validateRepoSlug(bad)).toThrow(CiAuditError);
    expect(validateRepoSlug('acme/.github')).toBe('acme/.github');
    expect(validateRepoSlug('acme/a..b')).toBe('acme/a..b');
    const dir = makeDir('ci-speed-e-slug-');
    for (const mode of ['speed', 'run']) {
      let calls = 0;
      const transport: HistoryTransport = { async getJson(): Promise<TransportResponse> { calls++; return { status: 404, headers: {}, data: {} }; } };
      const code = await ciAuditMain([mode, '--root', dir, '--repo', 'acme/..', '--no-cache', '--json'], {
        stdout: () => {}, stderr: () => {}, cwd: () => dir, transport, nowMs: () => eMs,
      });
      expect([mode, code, calls]).toEqual([mode, 2, 0]);
    }
  });

  test('public-safe output breaks every inline link form and scrubs check notes the same way as findings', () => {
    for (const raw of ['![](https://evil.test/x.png)', '[[a](https://b.test)](https://c.test)', '[x]()', '[a](b) [c](d)', '![alt](u)![](v)']) {
      const once = neutralizeMarkdownLinks(raw);
      expect(once).not.toContain('](');
      expect(neutralizeMarkdownLinks(once)).toBe(once);
    }
    expect(neutralizeMarkdownLinks('see [docs](https://ok.test)')).toBe('see docs (https://ok.test)');
    const rep = sanitizeReportForPublic({
      schema_version: 1, mode: 'static', status: 'pass', coverage: 'static', rates_as_of: '2026-11-01', generated_at: '2026-12-08T00:00:00Z',
      repo_root: '/tmp/x', config_source: 'none', workflows_discovered: 1, workflows_parsed: 0,
      workflows_failed: [{ file: 'w.yml', error: 'bad [click](https://evil.test)' }],
      checks: [{ id: 'CI-13', status: 'unverified', findings_count: 0, note: 'see ![](https://evil.test/p.png)' }],
      findings: [], waived_findings: [], expired_waivers: [{ fingerprint: 'CI-13:[f](https://evil.test)', reason: '[r](https://evil.test)', expires: '2026-01-01', original_severity: 'medium' }],
      counts: { critical: 0, high: 0, medium: 0, low: 0, info: 0, waived: 0, expired_waivers: 1, unverified: 1 },
    });
    expect(JSON.stringify(rep)).not.toContain('](');
  });

  test('unknown queue time stays unknown when upstream wait is subtracted', () => {
    const yaml = [
      'name: CI', 'on: pull_request', 'jobs:',
      '  a: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo a }] }',
      '  b: { runs-on: ubuntu-24.04, timeout-minutes: 10, needs: [a], steps: [{ run: echo b }] }',
    ].join('\n');
    const wf = parseWorkflowYaml('.github/workflows/ci.yml', yaml);
    const repo = commitWorkflows({ '.github/workflows/ci.yml': yaml });
    const runs: HistoryRun[] = [];
    const jobs = new Map<string, HistoryJob[]>();
    for (let i = 0; i < 6; i++) {
      const b = eMs - i * 3600_000;
      const id = 8700 + i;
      runs.push(makeRun({ id, workflowPath: wf.file, headSha: repo.headSha, baseMs: b, elapsedS: 60 }));
      jobs.set(`${id}:1`, [
        makeJob({ id: id * 10 + 1, runId: id, name: 'a', baseMs: b, createdOffsetS: 0, startOffsetS: 2, endOffsetS: 30 }),
        { ...makeJob({ id: id * 10 + 2, runId: id, name: 'b', baseMs: b, startOffsetS: 31, endOffsetS: 60 }), created_at: null },
      ]);
    }
    const res = analyze([wf], runs, jobs, repo.repoRoot);
    // Only job "a" has a measured queue time; "b" must not be counted as a 0s wait.
    expect(res.speed.queue_wait.gating_jobs_sampled).toBe(6);
    expect(res.speed.queue_wait.waiting_p50_s).toBe(2);
  });

  test('unscoped waivers never fall back onto repo-scoped runtime CI-04/CI-05 findings', () => {
    const mk = (id: 'CI-04' | 'CI-10', fingerprint: string): Finding => ({
      id, fingerprint, severity: 'medium', status: 'open', category: 'c', title: 't', file: '.github/workflows/ci.yml', evidence: 'e', recommendation: 'r',
    });
    const res = applyWaivers(
      [mk('CI-04', 'CI-04:a/b:.github/workflows/ci.yml:jobs.build:runtime'), mk('CI-10', 'CI-10:a/b:.github/workflows/ci.yml:jobs.build:s0')],
      {
        schema_version: 1,
        waivers: [
          { fingerprint: 'CI-04:.github/workflows/ci.yml:jobs.build:runtime', reason: 'other repo', expires: '2099-01-01', approved_by: 'm' },
          { fingerprint: 'CI-10:.github/workflows/ci.yml:jobs.build:s0', reason: 'ok', expires: '2099-01-01', approved_by: 'm' },
        ],
      },
      '2026-12-08',
    );
    expect(res.active.map((f) => f.id)).toEqual(['CI-04']);
    expect(res.waived.map((f) => f.id)).toEqual(['CI-10']);
  });

  test('legacy unscoped waivers stay scoped to their owning repo in multi-repo runs without cross-repo bleed or slot theft', () => {
    const mk = (repo: string, check: 'CI-10' | 'CI-13' = 'CI-10'): Finding => ({
      id: check,
      fingerprint: check === 'CI-10'
        ? `CI-10:${repo}:.github/workflows/ci.yml:jobs.build:s0`
        : `CI-13:${repo}:.github/workflows/ci.yml:unsharded:unit`,
      severity: 'medium',
      status: 'open',
      category: 'c',
      title: 't',
      file: '.github/workflows/ci.yml',
      evidence: 'e',
      recommendation: 'r',
    });
    const unscopedCfg = {
      schema_version: 1 as const,
      waivers: [
        { fingerprint: 'CI-10:.github/workflows/ci.yml:jobs.build:s0', reason: 'beta checkout legacy waiver', expires: '2099-01-01', approved_by: 'maintainer' },
      ],
    };

    // 1. With unscopedWaiverRepo='Acme/Beta' (case-insensitive), acme/alpha (sorted first) cannot steal acme/beta's waiver slot
    const scoped = applyWaivers([mk('acme/alpha'), mk('acme/beta')], unscopedCfg, '2026-12-10', false, { unscopedWaiverRepo: 'Acme/Beta' });
    expect(scoped.active.map((f) => f.fingerprint)).toEqual(['CI-10:acme/alpha:.github/workflows/ci.yml:jobs.build:s0']);
    expect(scoped.waived.map((f) => f.fingerprint)).toEqual(['CI-10:acme/beta:.github/workflows/ci.yml:jobs.build:s0']);

    // 2. Expired unscoped waiver owned by acme/beta only marks acme/beta as expired_waiver (never acme/alpha)
    const expiredCfg = {
      schema_version: 1 as const,
      waivers: [
        { fingerprint: 'CI-10:.github/workflows/ci.yml:jobs.build:s0', reason: 'expired beta waiver', expires: '2025-01-01', approved_by: 'maintainer' },
      ],
    };
    const expiredRes = applyWaivers([mk('acme/alpha'), mk('acme/beta')], expiredCfg, '2026-12-10', false, { unscopedWaiverRepo: 'acme/beta' });
    expect(expiredRes.active.find((f) => f.fingerprint.includes('acme/alpha'))?.status).toBe('open');
    expect(expiredRes.active.find((f) => f.fingerprint.includes('acme/beta'))?.status).toBe('expired_waiver');
    expect(expiredRes.expired.map((e) => e.fingerprint)).toEqual(['CI-10:acme/beta:.github/workflows/ci.yml:jobs.build:s0']);

    // 3. Multi-repo batch with no declared owner repo (omitted opts) never bleeds an unscoped waiver onto any repo
    const directMulti = applyWaivers([mk('acme/alpha'), mk('acme/beta')], unscopedCfg, '2026-12-10');
    expect(directMulti.active.length).toBe(2);
    expect(directMulti.waived.length).toBe(0);

    // 4. Explicit null scope (e.g. fleet --config) disables unscoped fallback even when only one repo has a finding, while exact repo-scoped waivers still work
    const explicitFleetCfg = {
      schema_version: 1 as const,
      waivers: [
        { fingerprint: 'CI-10:.github/workflows/ci.yml:jobs.build:s0', reason: 'unscoped', expires: '2099-01-01', approved_by: 'maintainer' },
        { fingerprint: 'CI-13:acme/alpha:.github/workflows/ci.yml:unsharded:unit', reason: 'explicit repo-scoped', expires: '2099-01-01', approved_by: 'maintainer' },
      ],
    };
    const nullScope = applyWaivers(
      [mk('acme/alpha', 'CI-10'), mk('acme/alpha', 'CI-13')],
      explicitFleetCfg,
      '2026-12-10',
      false,
      { unscopedWaiverRepo: null },
    );
    expect(nullScope.active.map((f) => f.fingerprint)).toEqual(['CI-10:acme/alpha:.github/workflows/ci.yml:jobs.build:s0']);
    expect(nullScope.waived.map((f) => f.fingerprint)).toEqual(['CI-13:acme/alpha:.github/workflows/ci.yml:unsharded:unit']);
  });

  test('run listing counts completed runs toward the target and keeps pending ones', async () => {
    let calls = 0;
    const mk = (id: number, status: string) => ({
      id, workflow_id: 1, path: '.github/workflows/ci.yml', name: 'CI', head_sha: `s${id}`, head_branch: 'f', event: 'pull_request',
      status, conclusion: status === 'completed' ? 'success' : null, run_attempt: 1,
      created_at: isoAt(eMs - id * 60_000, 0), run_started_at: isoAt(eMs - id * 60_000, 0), updated_at: isoAt(eMs - id * 60_000, 30),
    });
    const transport: HistoryTransport = {
      async getJson(reqPath: string): Promise<TransportResponse> {
        calls++;
        const page = Number(new URL(`https://x.test/${reqPath}`).searchParams.get('page'));
        const runs = page === 1
          ? Array.from({ length: 100 }, (_, i) => mk(i + 1, i < 60 ? 'in_progress' : 'completed'))
          : page === 2 ? Array.from({ length: 50 }, (_, i) => mk(101 + i, 'completed')) : [];
        return { status: 200, headers: {}, data: { total_count: 150, workflow_runs: runs } };
      },
    };
    const res = await collectRecentRunsBounded(transport, {
      repo: 'acme/app', endpointBase: 'repos/acme/app/actions/workflows/1/runs', workflowPathHint: '.github/workflows/ci.yml',
      startIso: isoAt(eMs - 86_400_000, 0), endIso: isoAt(eMs, 0), targetRuns: 50, maxListCalls: 5, deadlineMs: eMs + 60_000,
      countsTowardTarget: (r) => r.status === 'completed', nowMs: () => eMs,
    });
    expect(calls).toBe(2);
    expect(res.runs.filter((r) => r.status === 'completed').length).toBe(90);
    expect(res.runs.filter((r) => r.status !== 'completed').length).toBe(60);
    expect(res.truncated).toBe(false);
  });

  test('a fully cached speed profile ignores a low rate limit, and a setup-phase deadline honors --allow-partial', async () => {
    const dir = makeDir('ci-speed-e-cli-');
    expect(gitRun(dir, ['init', '-b', 'main']).status).toBe(0);
    expect(gitRun(dir, ['remote', 'add', 'origin', 'https://github.com/acme/app.git']).status).toBe(0);
    writeFiles(dir, { '.github/workflows/ci.yml': 'name: CI\non: pull_request\njobs:\n  j: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo 1 }] }\n' });
    let remaining = 4900;
    let jobCalls = 0;
    const transport: HistoryTransport = {
      getRateLimitSnapshot: () => ({ remaining, resetAtMs: eMs + 1800_000 }),
      async getJson(apiPath: string): Promise<TransportResponse> {
        if (apiPath === 'repos/acme/app') return { status: 200, headers: {}, data: { private: false, visibility: 'public', default_branch: 'main' } };
        if (apiPath.startsWith('repos/acme/app/actions/workflows?')) return { status: 200, headers: {}, data: { total_count: 1, workflows: [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }] } };
        if (apiPath.startsWith('repos/acme/app/actions/workflows/1/runs?')) {
          const runs = Array.from({ length: 6 }, (_, i) => ({
            id: 8800 + i, workflow_id: 1, path: '.github/workflows/ci.yml', name: 'CI', head_sha: `c${i}`, head_branch: 'f', event: 'pull_request',
            status: 'completed', conclusion: 'success', run_attempt: 1,
            created_at: isoAt(eMs - (i + 1) * 3600_000, 0), run_started_at: isoAt(eMs - (i + 1) * 3600_000, 0), updated_at: isoAt(eMs - (i + 1) * 3600_000, 30),
          }));
          return { status: 200, headers: {}, data: { total_count: 6, workflow_runs: runs } };
        }
        const m = apiPath.match(/actions\/runs\/(\d+)\/attempts\/1\/jobs/);
        if (m) {
          jobCalls++;
          const b = eMs - (Number(m[1]) - 8800 + 1) * 3600_000;
          return { status: 200, headers: {}, data: { total_count: 1, jobs: [{ id: Number(m[1]) * 10, run_id: Number(m[1]), name: 'j', status: 'completed', conclusion: 'success', created_at: isoAt(b, 0), started_at: isoAt(b, 1), completed_at: isoAt(b, 30), labels: ['ubuntu-24.04'], steps: [] }] } };
        }
        return { status: 500, headers: {}, data: {} };
      },
    };
    const argv = ['speed', '--root', dir, '--workflow', 'ci.yml', '--json'];
    const io = { stdout: () => {}, stderr: () => {}, cwd: () => dir, transport, nowMs: () => eMs };
    expect(await ciAuditMain(argv, io)).toBe(0);
    expect(jobCalls).toBe(6);
    // Everything is cached now: zero job calls are planned, so 0 remaining must not block the profile.
    remaining = 0;
    expect(await ciAuditMain(argv, io)).toBe(0);
    expect(jobCalls).toBe(6);
    // An uncached profile with the same budget is still refused.
    expect(await ciAuditMain([...argv, '--no-cache'], io)).toBe(3);

    // The deadline expires on the very first request, before any run is listed.
    const expired: HistoryTransport = {
      async getJson(): Promise<TransportResponse> {
        throw new CiAuditError('CI_AUDIT_TRUNCATED', 4, 'GitHub API collection reached --deadline-s before finishing; raise --deadline-s or pass --allow-partial.', '--deadline-s');
      },
    };
    let partialOut = '';
    expect(await ciAuditMain(['speed', '--root', dir, '--no-cache', '--allow-partial', '--json'], { ...io, transport: expired, stdout: (s: string) => { partialOut += s; } })).toBe(0);
    const partial = JSON.parse(partialOut) as AuditReport;
    expect(partial.status).toBe('incomplete');
    expect(partial.coverage).toBe('lower_bound');
    expect(partial.speed?.status).toBe('no_eligible_runs');
    expect(await ciAuditMain(['speed', '--root', dir, '--no-cache', '--json'], { ...io, transport: expired })).toBe(4);
  });
  test('PR wall time counts sibling workflows with no job sample, and the critical path follows the workflow that finished last', () => {
    const unitYaml = 'name: Unit\non: pull_request\njobs:\n  unit: { runs-on: ubuntu-24.04, timeout-minutes: 20, steps: [{ run: echo unit }] }\n';
    const integYaml = 'name: Integ\non: pull_request\njobs:\n  integ: { runs-on: ubuntu-24.04, timeout-minutes: 20, steps: [{ run: echo integ }] }\n';
    const repo = commitWorkflows({ '.github/workflows/unit.yml': unitYaml, '.github/workflows/integ.yml': integYaml });
    const unitWf = parseWorkflowYaml('.github/workflows/unit.yml', unitYaml);
    const integWf = parseWorkflowYaml('.github/workflows/integ.yml', integYaml);

    // (a) Only the 300s workflow got a job sample; its 450s sibling is known from the run list alone.
    const sampled: HistoryRun[] = [];
    const listed: HistoryRun[] = [];
    const jobs = new Map<string, HistoryJob[]>();
    for (let i = 0; i < 6; i++) {
      const b = eMs - i * 3600_000;
      const u = 9100 + i * 2;
      const unitRun = makeRun({ id: u, workflowId: 1, workflowPath: unitWf.file, name: 'Unit', headSha: repo.headShas[i]!, baseMs: b, elapsedS: 300 });
      sampled.push(unitRun);
      listed.push(unitRun, makeRun({ id: u + 1, workflowId: 2, workflowPath: integWf.file, name: 'Integ', headSha: repo.headShas[i]!, baseMs: b, elapsedS: 450 }));
      jobs.set(`${u}:1`, [makeJob({ id: u * 10, runId: u, name: 'unit', baseMs: b, startOffsetS: 0, endOffsetS: 300 })]);
    }
    const res = analyzeRepoSpeed({
      repo: 'acme/app', repoRoot: repo.repoRoot, visibility: 'public',
      windowStart: isoAt(eMs - 7 * 86_400_000, 0), windowEnd: isoAt(eMs, 0),
      samplingBasis: 'focused_pr', workflows: [unitWf, integWf], phase1Runs: listed, selectedRuns: sampled, jobsByRunAttempt: jobs, thresholds: DEFAULT_THRESHOLDS,
    });
    expect(res.speed.wall_p50_s).toBe(450);
    expect(res.speed.timing_only_runs).toBe(6);
    expect(res.speed.runs_analyzed).toBe(6);
    // The PR was waiting on the unsampled workflow, so the sampled job is never called critical, and never high.
    expect(res.speed.bottlenecks.find((b) => b.job === 'unit')?.critical_path_share_pct).toBe(0);
    expect(res.findings.find((f) => f.key_path === 'jobs.unit')?.severity).toBe('medium');
    expect(res.speed.step_breakdown).toBe('unavailable');
    expect(renderSpeedMarkdownSection(res.speed, false).join('\n')).toContain('6 sibling run(s) counted from run-list timing only');

    // (b) Staggered starts: the 300s workflow ends at 300s, the 250s one starts at 200s and ends at 450s.
    const stag: HistoryRun[] = [];
    const stagJobs = new Map<string, HistoryJob[]>();
    for (let i = 0; i < 6; i++) {
      const b = eMs - i * 3600_000;
      const u = 9200 + i * 2;
      const g = u + 1;
      stag.push(makeRun({ id: u, workflowId: 1, workflowPath: unitWf.file, name: 'Unit', headSha: repo.headShas[i]!, baseMs: b, elapsedS: 300 }));
      stag.push(makeRun({ id: g, workflowId: 2, workflowPath: integWf.file, name: 'Integ', headSha: repo.headShas[i]!, baseMs: b + 200_000, elapsedS: 250 }));
      stagJobs.set(`${u}:1`, [makeJob({ id: u * 10, runId: u, name: 'unit', baseMs: b, startOffsetS: 0, endOffsetS: 300 })]);
      stagJobs.set(`${g}:1`, [makeJob({ id: g * 10, runId: g, name: 'integ', baseMs: b + 200_000, startOffsetS: 0, endOffsetS: 250 })]);
    }
    const staggered = analyze([unitWf, integWf], stag, stagJobs, repo.repoRoot);
    expect(staggered.speed.wall_p50_s).toBe(450);
    expect(staggered.speed.timing_only_runs).toBe(0);
    expect(staggered.speed.bottlenecks.find((b) => b.job === 'integ')?.critical_path_share_pct).toBe(100);
    expect(staggered.speed.bottlenecks.find((b) => b.job === 'unit')?.critical_path_share_pct).toBe(0);
    expect(staggered.speed.long_pole_job).toBe('integ');
  });

  test('a reusable-workflow caller reports observed wall time and claims no job order', () => {
    const yaml = [
      'name: CI', 'on: pull_request', 'jobs:',
      '  scan:',
      '    uses: ./.github/workflows/scan.yml',
    ].join('\n');
    const wf = parseWorkflowYaml('.github/workflows/ci.yml', yaml);
    const repo = commitWorkflows({ '.github/workflows/ci.yml': yaml });
    const runs: HistoryRun[] = [];
    const jobs = new Map<string, HistoryJob[]>();
    for (let i = 0; i < 6; i++) {
      const b = eMs - i * 3600_000;
      const id = 9300 + i;
      runs.push(makeRun({ id, workflowPath: wf.file, headSha: repo.headShas[i]!, baseMs: b, elapsedS: 200 }));
      // The called workflow runs "check" after "build"; the caller's YAML cannot show that.
      jobs.set(`${id}:1`, [
        makeJob({ id: id * 10 + 1, runId: id, name: 'scan / build', baseMs: b, startOffsetS: 0, endOffsetS: 100 }),
        makeJob({ id: id * 10 + 2, runId: id, name: 'scan / check', baseMs: b, createdOffsetS: 100, startOffsetS: 100, endOffsetS: 200 }),
      ]);
    }
    const res = analyze([wf], runs, jobs, repo.repoRoot);
    expect(res.speed.wall_p50_s).toBe(200);
    expect(res.speed.gate_basis).toBe('observed_workflow_elapsed');
    expect(res.speed.bottlenecks.every((b) => b.critical_path_share_pct === 0 && !b.on_critical_path)).toBe(true);
  });

  test('the sample floor counts distinct commits, never re-dispatches of one commit', () => {
    const wf = parseWorkflowYaml('.github/workflows/ci.yml', 'name: CI\non: pull_request\njobs:\n  slow: { runs-on: ubuntu-24.04, timeout-minutes: 20, steps: [{ run: echo slow }] }\n');
    const mk = (headOf: (i: number) => string, idBase: number) => {
      const runs: HistoryRun[] = [];
      const jobs = new Map<string, HistoryJob[]>();
      for (let i = 0; i < 5; i++) {
        const b = eMs - i * 3600_000;
        const id = idBase + i;
        runs.push(makeRun({ id, workflowPath: wf.file, headSha: headOf(i), baseMs: b, elapsedS: 400 }));
        jobs.set(`${id}:1`, [makeJob({
          id: id * 10, runId: id, name: 'slow', baseMs: b, startOffsetS: 0, endOffsetS: 400,
          steps: [
            { number: 1, name: 'Cache cargo', startOffsetS: 0, endOffsetS: 20 },
            { number: 2, name: 'Run tests', startOffsetS: 20, endOffsetS: 370 },
            { number: 3, name: 'Post Cache cargo', startOffsetS: 370, endOffsetS: 400 },
          ],
        })]);
      }
      return analyze([wf], runs, jobs, null);
    };
    // Five dispatches of one commit, an hour apart: one sample.
    const redispatched = mk(() => 'same-sha', 9400);
    expect(redispatched.speed.status).toBe('insufficient_samples');
    expect(redispatched.checks.find((c) => c.id === 'CI-13')?.status).toBe('unverified');
    expect(redispatched.findings).toEqual([]);
    expect(redispatched.speed.cache_leads).toEqual([]);
    // The same timings on five commits are five samples.
    const distinct = mk((i) => `sha-${i}`, 9500);
    expect(distinct.speed.status).toBe('ok');
    expect(distinct.findings.map((f) => f.category).sort()).toEqual(['cache-overhead-lead', 'cache-save-tax', 'unsharded-long-pole']);
  });

  test('--workflow on a workflow with no PR trigger reports no PR timing, and a full last page on the window\'s first second is recorded as uncovered', async () => {
    const dir = makeDir('ci-speed-e-nightly-');
    expect(gitRun(dir, ['init', '-b', 'main']).status).toBe(0);
    expect(gitRun(dir, ['remote', 'add', 'origin', 'https://github.com/acme/app.git']).status).toBe(0);
    writeFiles(dir, { '.github/workflows/nightly.yml': 'name: Nightly\non:\n  schedule:\n    - cron: "0 3 * * *"\njobs:\n  bench: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo bench }] }\n' });
    let jobCalls = 0;
    const transport: HistoryTransport = {
      getRateLimitSnapshot: () => ({ remaining: 4900, resetAtMs: eMs + 1800_000 }),
      async getJson(apiPath: string): Promise<TransportResponse> {
        if (apiPath === 'repos/acme/app') return { status: 200, headers: {}, data: { private: false, visibility: 'public', default_branch: 'main' } };
        if (apiPath.startsWith('repos/acme/app/actions/workflows?')) return { status: 200, headers: {}, data: { total_count: 1, workflows: [{ id: 7, name: 'Nightly', path: '.github/workflows/nightly.yml', state: 'active' }] } };
        if (apiPath.startsWith('repos/acme/app/actions/workflows/7/runs?')) {
          const runs = Array.from({ length: 6 }, (_, i) => ({
            id: 9600 + i, workflow_id: 7, path: '.github/workflows/nightly.yml', name: 'Nightly', head_sha: `n${i}`, head_branch: 'main', event: 'schedule',
            status: 'completed', conclusion: 'success', run_attempt: 1,
            created_at: isoAt(eMs - (i + 1) * 3600_000, 0), run_started_at: isoAt(eMs - (i + 1) * 3600_000, 0), updated_at: isoAt(eMs - (i + 1) * 3600_000, 299),
          }));
          return { status: 200, headers: {}, data: { total_count: 6, workflow_runs: runs } };
        }
        if (apiPath.includes('/jobs?')) jobCalls++;
        return { status: 500, headers: {}, data: {} };
      },
    };
    let out = '';
    const code = await ciAuditMain(['speed', '--root', dir, '--workflow', 'nightly.yml', '--no-cache', '--json'], {
      stdout: (s2) => { out += s2; }, stderr: () => {}, cwd: () => dir, transport, nowMs: () => eMs,
    });
    expect(code).toBe(0);
    const speed = (JSON.parse(out) as AuditReport).speed!;
    // Scheduled runs are not PR runs: nothing is profiled and nothing is labelled focused_pr timing.
    expect([speed.status, speed.runs_analyzed, speed.wall_p50_s, jobCalls]).toEqual(['no_eligible_runs', 0, null, 0]);

    // 1,010 runs share the window's first second: ten full pages return 1,000 of them.
    const startIso = isoAt(eMs - 86_400_000, 0);
    const boundary: HistoryTransport = {
      async getJson(reqPath: string): Promise<TransportResponse> {
        const page = Number(new URL(`https://x.test/${reqPath}`).searchParams.get('page'));
        const runs = Array.from({ length: 100 }, (_, i) => ({
          id: page * 1000 + i, workflow_id: 1, path: '.github/workflows/ci.yml', name: 'CI', head_sha: `b${page}-${i}`, head_branch: 'f', event: 'pull_request',
          status: 'completed', conclusion: 'success', run_attempt: 1, created_at: startIso, run_started_at: startIso, updated_at: startIso,
        }));
        return { status: 200, headers: {}, data: { total_count: 1010, workflow_runs: runs } };
      },
    };
    const res = await collectRecentRunsBounded(boundary, {
      repo: 'acme/app', endpointBase: 'repos/acme/app/actions/workflows/1/runs', workflowPathHint: '.github/workflows/ci.yml',
      startIso, endIso: isoAt(eMs, 0), targetRuns: 5000, maxListCalls: 40, deadlineMs: eMs + 60_000, nowMs: () => eMs,
    });
    expect(res.runs.length).toBe(1000);
    expect(res.truncated).toBe(true);
    expect(res.uncoveredRanges).toEqual([{ repo: 'acme/app', workflow: '.github/workflows/ci.yml', start_iso: startIso, end_iso: startIso.replace('.000Z', 'Z'), reason: 'list_call_cap' }]);
  });

  test('CI-12 sees needs outputs in container, services, environment, outputs and concurrency before calling an edge removable', () => {
    const dir = makeDir('ci-speed-e-ci12-');
    const lintJob = (id: string, extra: string[]) => [
      `  ${id}:`,
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 10',
      '    needs: [build]',
      ...extra,
      '    steps: [{ run: npx eslint . }]',
    ];
    writeFiles(dir, {
      '.github/workflows/pr.yml': [
        'name: PR', 'on: pull_request', 'jobs:',
        '  build:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    outputs: { image: img, port: "5432" }',
        '    steps: [{ run: npm run build }]',
        ...lintJob('lint-container', ['    container:', '      image: ${{ needs.build.outputs.image }}']),
        ...lintJob('lint-container-string', ['    container: ${{ needs.build.outputs.image }}']),
        ...lintJob('lint-services', ['    services:', '      db:', '        image: postgres:${{ needs.build.outputs.port }}']),
        ...lintJob('lint-environment', ['    environment:', '      name: preview', '      url: https://${{ needs.build.outputs.image }}.example.test']),
        ...lintJob('lint-outputs', ['    outputs:', '      seen: ${{ needs.build.outputs.image }}']),
        ...lintJob('lint-concurrency', ['    concurrency:', "      group: lint-${{ needs['build'].outputs.image }}"]),
        ...lintJob('lint-bad', []),
      ].join('\n'),
    });
    const { report } = runStaticAudit({ repoRoot: dir, todayIsoDate: '2026-12-08' });
    expect(report.findings.filter((f) => f.id === 'CI-12').map((f) => f.key_path)).toEqual(['jobs.lint-bad.needs']);
  });

  test('--snapshot-out is written last, so a failed --out leaves no snapshot and a failed snapshot names what was already written', async () => {
    const dir = makeDir('ci-speed-e-snap-');
    const csvPath = path.join(dir, 'bill.csv');
    fs.writeFileSync(csvPath, 'date,provider,repo,runner_label,minutes,billed_usd\n2026-11-03,ubicloud,acme/app,ubicloud-standard-4,100,0.16\n');
    const blocked = path.join(dir, 'is-a-dir');
    fs.mkdirSync(blocked);
    const base = ['run', '--root', dir, '--offline', '--repo', 'acme/app', '--billing-csv', csvPath, '--today', '2026-11-09', '--json'];
    const runCli = async (extra: string[]) => {
      let err = '';
      const code = await ciAuditMain([...base, ...extra], { stdout: () => {}, stderr: (s2) => { err += s2; }, cwd: () => dir });
      return { code, recovery: (JSON.parse(err.trim().split('\n').pop()!) as { recovery: { side_effect: string; committed_files?: string[] } }).recovery };
    };

    // --out cannot be written: nothing is committed, the snapshot included.
    const snapA = path.join(dir, 'snap-a.json');
    const failedOut = await runCli(['--out', blocked, '--snapshot-out', snapA]);
    expect(failedOut.code).toBe(2);
    expect(fs.existsSync(snapA)).toBe(false);
    expect(failedOut.recovery.side_effect).toBe('none');

    // --snapshot-out cannot be written: the report already on disk is reported, not hidden.
    const outB = path.join(dir, 'report-b.json');
    const failedSnap = await runCli(['--out', outB, '--snapshot-out', blocked]);
    expect(failedSnap.code).toBe(2);
    expect(fs.existsSync(outB)).toBe(true);
    expect(failedSnap.recovery.side_effect).toBe('partial');
    expect(failedSnap.recovery.committed_files?.map((f) => path.basename(f))).toEqual(['report-b.json']);

    // Both writable: both written.
    const outC = path.join(dir, 'report-c.json');
    const snapC = path.join(dir, 'snap-c.json');
    expect(await ciAuditMain([...base, '--out', outC, '--snapshot-out', snapC], { stdout: () => {}, stderr: () => {}, cwd: () => dir })).toBe(0);
    expect(JSON.parse(fs.readFileSync(snapC, 'utf8')).snapshots.length).toBe(1);
  });

  test('run-mode --repo rejects query, fragment, encoded and backslash dot segments before any request, and --today rejects impossible dates', async () => {
    const dir = makeDir('ci-speed-e-repo-');
    for (const bad of ['acme/app?per_page=1', 'acme/app#frag', 'acme/a b', 'acme/a\tb', 'acme/%2e%2e', 'acme\\..\\..\\user', 'acme/app\u0000']) {
      let calls = 0;
      const transport: HistoryTransport = { async getJson(): Promise<TransportResponse> { calls++; return { status: 404, headers: {}, data: {} }; } };
      const code = await ciAuditMain(['run', '--root', dir, '--repo', bad, '--no-cache', '--json'], {
        stdout: () => {}, stderr: () => {}, cwd: () => dir, transport, nowMs: () => eMs,
      });
      expect([bad, code, calls]).toEqual([bad, 2, 0]);
    }
    for (const day of ['2026-13-45', '2026-02-30']) {
      expect(await ciAuditMain(['static', '--root', dir, '--today', day, '--json'], { stdout: () => {}, stderr: () => {}, cwd: () => dir })).toBe(2);
    }
  });

  test('the CI-10 copy-paste recipe authenticates its base fetch the same way the PR template does', () => {
    const doc = fs.readFileSync(path.join(ROOT, 'docs', 'ci-audit.md'), 'utf8');
    const recipe = doc.slice(doc.indexOf('### `CI-10`:'), doc.indexOf('### `CI-11`:'));
    const template = fs.readFileSync(path.join(ROOT, 'ci-audit', 'templates', 'ci-audit-pr.yml'), 'utf8');
    // persist-credentials: false leaves no token behind, so an unauthenticated fetch fails on a private repo.
    expect(recipe).toContain('persist-credentials: false');
    for (const line of [
      'GH_TOKEN: ${{ github.token }}',
      'GIT_CONFIG_KEY_0="http.${GITHUB_SERVER_URL}/.extraheader"',
      'git fetch --no-tags --depth=1 origin "refs/heads/${GITHUB_BASE_REF}:refs/remotes/origin/${GITHUB_BASE_REF}"',
    ]) {
      expect(recipe).toContain(line);
      expect(template).toContain(line);
    }
  });
  test('a short workflow that runs long after CI finished never becomes the run the PR waited for', () => {
    const ciYaml = 'name: CI\non: pull_request\njobs:\n  suite: { runs-on: ubuntu-24.04, timeout-minutes: 20, steps: [{ run: echo suite }] }\n';
    const labelYaml = 'name: Label\non: pull_request\njobs:\n  label: { runs-on: ubuntu-24.04, timeout-minutes: 5, steps: [{ run: echo label }] }\n';
    const repo = commitWorkflows({ '.github/workflows/ci.yml': ciYaml, '.github/workflows/label.yml': labelYaml });
    const ciWf = parseWorkflowYaml('.github/workflows/ci.yml', ciYaml);
    const labelWf = parseWorkflowYaml('.github/workflows/label.yml', labelYaml);
    const ciRuns: HistoryRun[] = [];
    const labelRuns: HistoryRun[] = [];
    const jobs = new Map<string, HistoryJob[]>();
    for (let i = 0; i < 6; i++) {
      const b = eMs - i * 3600_000;
      const c = 9700 + i * 2;
      const l = c + 1;
      // CI runs 0-240s; the 5s labeler fires 400s after CI finished (a later PR event on the same commit).
      ciRuns.push(makeRun({ id: c, workflowId: 1, workflowPath: ciWf.file, name: 'CI', headSha: repo.headShas[i]!, baseMs: b, elapsedS: 240 }));
      labelRuns.push(makeRun({ id: l, workflowId: 2, workflowPath: labelWf.file, name: 'Label', headSha: repo.headShas[i]!, baseMs: b + 640_000, elapsedS: 5 }));
      jobs.set(`${c}:1`, [makeJob({ id: c * 10, runId: c, name: 'suite', baseMs: b, startOffsetS: 0, endOffsetS: 240 })]);
      jobs.set(`${l}:1`, [makeJob({ id: l * 10, runId: l, name: 'label', baseMs: b + 640_000, startOffsetS: 0, endOffsetS: 5 })]);
    }
    const all = [...ciRuns, ...labelRuns];
    // Both analyzed, then with the labeler known from the run list only.
    for (const selected of [all, ciRuns]) {
      const res = analyzeRepoSpeed({
        repo: 'acme/app', repoRoot: repo.repoRoot, visibility: 'public',
        windowStart: isoAt(eMs - 7 * 86_400_000, 0), windowEnd: isoAt(eMs, 0),
        samplingBasis: 'focused_pr', workflows: [ciWf, labelWf], phase1Runs: all, selectedRuns: selected, jobsByRunAttempt: jobs, thresholds: DEFAULT_THRESHOLDS,
      });
      expect(res.speed.wall_p50_s).toBe(240);
      expect(res.speed.timing_only_runs).toBe(0);
      expect(res.speed.long_pole_job).toBe('suite');
      expect(res.speed.bottlenecks.find((b) => b.job === 'suite')?.critical_path_share_pct).toBe(100);
      expect(res.speed.bottlenecks.find((b) => b.job === 'label')?.critical_path_share_pct ?? 0).toBe(0);
      expect(res.findings.find((f) => f.key_path === 'jobs.suite')?.severity).toBe('high');
    }
  });

  test('a longer unsampled workflow that runs long after CI never drops the sampled commit', () => {
    const lintYaml = 'name: Lint\non: pull_request\njobs:\n  lint: { runs-on: ubuntu-24.04, timeout-minutes: 5, steps: [{ run: echo lint }] }\n';
    const e2eYaml = 'name: E2E\non: pull_request\njobs:\n  e2e: { runs-on: ubuntu-24.04, timeout-minutes: 20, steps: [{ run: echo e2e }] }\n';
    const repo = commitWorkflows({ '.github/workflows/lint.yml': lintYaml, '.github/workflows/e2e.yml': e2eYaml });
    const lintWf = parseWorkflowYaml('.github/workflows/lint.yml', lintYaml);
    const e2eWf = parseWorkflowYaml('.github/workflows/e2e.yml', e2eYaml);
    const lintRuns: HistoryRun[] = [];
    const e2eRuns: HistoryRun[] = [];
    const jobs = new Map<string, HistoryJob[]>();
    for (let i = 0; i < 6; i++) {
      const b = eMs - i * 3600_000;
      const c = 9900 + i * 2;
      // Lint runs 0-60s and is sampled; the 300s e2e starts at 600s and is known from the run list only.
      lintRuns.push(makeRun({ id: c, workflowId: 1, workflowPath: lintWf.file, name: 'Lint', headSha: repo.headShas[i]!, baseMs: b, elapsedS: 60 }));
      e2eRuns.push(makeRun({ id: c + 1, workflowId: 2, workflowPath: e2eWf.file, name: 'E2E', headSha: repo.headShas[i]!, baseMs: b + 600_000, elapsedS: 300 }));
      jobs.set(`${c}:1`, [makeJob({ id: c * 10, runId: c, name: 'lint', baseMs: b, startOffsetS: 0, endOffsetS: 60 })]);
    }
    const res = analyzeRepoSpeed({
      repo: 'acme/app', repoRoot: repo.repoRoot, visibility: 'public',
      windowStart: isoAt(eMs - 7 * 86_400_000, 0), windowEnd: isoAt(eMs, 0),
      samplingBasis: 'focused_pr', workflows: [lintWf, e2eWf], phase1Runs: [...lintRuns, ...e2eRuns], selectedRuns: lintRuns, jobsByRunAttempt: jobs, thresholds: DEFAULT_THRESHOLDS,
    });
    expect(res.speed.wall_p50_s).toBe(60);
    expect(res.speed.timing_only_runs).toBe(0);
    expect(res.speed.long_pole_job).toBe('lint');
  });

  test('a job id that only contains a shard word is not a shard', () => {
    for (const name of ['sync-s3-bucket', 'test-code-split', 'test-bucket-read', 'test-partition-pruning', 'deploy-bucket/validate-policy']) {
      expect(parseShardIdentityLinear(name)).toBeNull();
    }
    expect(parseShardIdentityLinear('test-shard-1')).toMatchObject({ group: 'test', shardLabel: 'shard-1' });
    expect(parseShardIdentityLinear('e2e_shard_2')).toMatchObject({ group: 'e2e', shardLabel: 'shard_2' });
  });

  test('--workflow overrides speed.ignore_workflows, CI-04 rows are recounted from findings, and spaceless shard job ids are grouped', () => {
    const wf = parseWorkflowYaml('.github/workflows/weekly.yml', 'name: Weekly\non: pull_request\njobs:\n  audit: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo audit }] }\n');
    const runs: HistoryRun[] = [];
    const jobs = new Map<string, HistoryJob[]>();
    for (let i = 0; i < 5; i++) {
      const b = eMs - i * 3600_000;
      runs.push(makeRun({ id: 9800 + i, workflowPath: wf.file, headSha: `w${i}`, baseMs: b, elapsedS: 30 }));
      jobs.set(`${9800 + i}:1`, [makeJob({ id: 98000 + i, runId: 9800 + i, name: 'audit', baseMs: b, startOffsetS: 0, endOffsetS: 30 })]);
    }
    const base = {
      repo: 'acme/app', repoRoot: null, visibility: 'public' as const,
      windowStart: isoAt(eMs - 7 * 86_400_000, 0), windowEnd: isoAt(eMs, 0),
      samplingBasis: 'focused_pr' as const, workflows: [wf], phase1Runs: runs, selectedRuns: runs, jobsByRunAttempt: jobs, thresholds: DEFAULT_THRESHOLDS,
      config: { schema_version: 1 as const, speed: { ignore_workflows: ['weekly.yml'] } },
    };
    // Ignored by config: nothing profiled. Named with --workflow: the explicit request wins.
    expect(analyzeRepoSpeed(base).speed.runs_analyzed).toBe(0);
    expect(analyzeRepoSpeed({ ...base, workflowFilter: 'weekly.yml' }).speed.runs_analyzed).toBe(5);

    const ci04 = (status: Finding['status']): Finding => ({
      id: 'CI-04', fingerprint: `CI-04:w:${status}`, severity: 'medium', status, category: 'c', title: 't', file: 'w', evidence: 'e', recommendation: 'r',
    });
    // Run mode keeps only the runtime CI-04 row; open static findings must still show in it.
    expect(summarizeChecks([{ id: 'CI-04', status: 'pass', findings_count: 0 }], [ci04('open'), ci04('open')])).toEqual([{ id: 'CI-04', status: 'findings', findings_count: 2 }]);
    expect(summarizeChecks([{ id: 'CI-04', status: 'unverified_dynamic', findings_count: 0, note: 'n' }], [ci04('unverified_dynamic')])[0]).toMatchObject({ status: 'unverified_dynamic', findings_count: 0 });

    expect(parseShardIdentityLinear('test-shard-1')).toMatchObject({ group: 'test', shardLabel: 'shard-1' });
    expect(parseShardIdentityLinear('e2e_shard_2')).toMatchObject({ group: 'e2e', shardLabel: 'shard_2' });
    expect(parseShardIdentityLinear('sharding-docs')).toBeNull();
    expect(parseShardIdentityLinear('build')).toBeNull();
  });

  test('analyzeRepoSpeed resolves historical runner rates from job dates for CI-13 estimated_delta_usd', () => {
    const wf = parseWorkflowYaml(
      '.github/workflows/ci.yml',
      'name: CI\non: pull_request\njobs:\n  long-test:\n    runs-on: ubicloud-standard-8\n    timeout-minutes: 20\n    steps:\n      - uses: actions/checkout@v4\n      - run: bun test\n',
    );
    const makeSpeedCase = (baseIso: string) => {
      const baseMs = Date.parse(baseIso);
      const runs: HistoryRun[] = [];
      const jobs = new Map<string, HistoryJob[]>();
      for (let i = 0; i < 5; i++) {
        const b = baseMs - i * 3600_000;
        const id = 9900 + i;
        runs.push(makeRun({ id, workflowPath: wf.file, headSha: `h-${baseIso}-${i}`, baseMs: b, elapsedS: 240 }));
        jobs.set(`${id}:1`, [
          makeJob({
            id: id * 10,
            runId: id,
            name: 'long-test',
            labels: ['ubicloud-standard-8'],
            baseMs: b,
            startOffsetS: 0,
            endOffsetS: 240,
            steps: [
              { name: 'Checkout', conclusion: 'success', number: 1, startOffsetS: 0, endOffsetS: 60 },
              { name: 'Run tests', conclusion: 'success', number: 2, startOffsetS: 60, endOffsetS: 240 },
            ],
          }),
        ]);
      }
      return analyzeRepoSpeed({
        repo: 'acme/app',
        repoRoot: null,
        visibility: 'public',
        windowStart: isoAt(baseMs - 7 * 86_400_000, 0),
        windowEnd: isoAt(baseMs, 0),
        samplingBasis: 'focused_pr',
        workflows: [wf],
        phase1Runs: runs,
        selectedRuns: runs,
        jobsByRunAttempt: jobs,
        thresholds: DEFAULT_THRESHOLDS,
      });
    };

    const apr = makeSpeedCase('2026-04-15T12:00:00Z');
    const nov = makeSpeedCase('2026-11-15T12:00:00Z');
    const aprFinding = apr.findings.find((f) => f.id === 'CI-13' && f.category === 'unsharded-long-pole');
    const novFinding = nov.findings.find((f) => f.id === 'CI-13' && f.category === 'unsharded-long-pole');
    expect(aprFinding?.estimated_delta_usd).toBeCloseTo(0.0032, 4);
    expect(novFinding?.estimated_delta_usd).toBeCloseTo(0.005, 4);
  });
});

