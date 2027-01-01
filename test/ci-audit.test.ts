import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { detectSoakInStep } from '../lib/ci-audit/checks/ci04-soak-paid-runner';
import { ciAuditMain } from '../lib/ci-audit/cli';
import {
  INCLUDED_ALLOWANCES_USD_PER_MONTH,
  RATE_HISTORY,
  RATES_AS_OF,
  classifyRunnerLabel,
  estimateAccountMarginalCost,
  normalizeAsOfDate,
  resolveUtcCalendarDay,
  safeExtractIsoDate,
} from '../lib/ci-audit/pricing';
import { escapePublicMarkdown } from '../lib/ci-audit/report';
import type { AuditReport } from '../lib/ci-audit/types';
import { classifyRunsOn, parseWorkflowYaml } from '../lib/ci-audit/yaml';
import { loadSkillPacks, resolveSkillPacks } from '../lib/skill-packs';
import { spawnSync } from '../lib/spawn-sync';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin', 'gstack-ci-audit');
const REPLAY_FIXTURE = path.join(ROOT, 'test', 'fixtures', 'ci-audit', 'pre-fix-replay');

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

function makeDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  tmpDirs.push(d);
  return d;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

function runCli(args: string[], opts: { cwd?: string; env?: Record<string, string | undefined> } = {}) {
  return spawnSync(process.execPath, [...bunIsolationArgs(), BIN, ...args], {
    cwd: opts.cwd ?? ROOT,
    env: opts.env ? { ...process.env, ...opts.env } : process.env,
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
  });
}

function initGitRepo(dir: string): (args: string[]) => void {
  const git = (args: string[]) => {
    const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 15_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'ci-audit-test@example.com']);
  git(['config', 'user.name', 'CI Audit Test']);
  return git;
}

describe('ci-audit static checks (positive + clean negative controls)', () => {
  test('CI-01 catches explicit premium and >=32 vCPU labels and ignores standard/16-core runners', () => {
    const dir = makeDir('ci-audit-ci01-');
    writeFiles(dir, {
      '.github/workflows/runners.yml': [
        'name: Runners',
        'on: workflow_dispatch',
        'jobs:',
        '  prem:',
        '    runs-on: ubicloud-premium-16',
        '    steps: [{ run: echo prem }]',
        '  giant:',
        '    runs-on: ubuntu-latest-64-cores',
        '    steps: [{ run: echo giant }]',
        '  ok_std:',
        '    runs-on: ubicloud-standard-16',
        '    steps: [{ run: echo ok }]',
        '  ok_free:',
        '    runs-on: ubuntu-24.04',
        '    steps: [{ run: echo free }]',
      ].join('\n'),
    });
    const res = runCli(['static', '--root', dir, '--json']);
    expect(res.status).toBe(0);
    const report = JSON.parse(res.stdout) as AuditReport;
    const ci01 = report.findings.filter((f) => f.id === 'CI-01');
    expect(ci01.map((f) => [f.fingerprint, f.severity])).toEqual([
      ['CI-01:.github/workflows/runners.yml:jobs.prem:ubicloud-premium-16', 'critical'],
      ['CI-01:.github/workflows/runners.yml:jobs.giant:ubuntu-latest-64-cores', 'high'],
    ]);
  });

  test('CI-03c flags volatile cache write keys and skips hashFiles and read-only restore', () => {
    const dir = makeDir('ci-audit-ci03c-');
    writeFiles(dir, {
      '.github/workflows/cache.yml': [
        'name: Cache',
        'on: workflow_dispatch',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-24.04',
        '    steps:',
        '      - id: bad-run-id',
        '        uses: actions/cache@v4',
        '        with:',
        '          path: node_modules',
        '          key: deps-${{ github.run_id }}',
        '      - id: bad-sha',
        '        uses: actions/cache/save@v4',
        '        with:',
        '          path: dist',
        '          key: build-${{ github.sha }}',
        '      - id: good-lockfile',
        '        uses: actions/cache@v4',
        '        with:',
        '          path: ~/.bun',
        "          key: bun-${{ hashFiles('bun.lock') }}",
        '      - id: readonly-restore',
        '        uses: actions/cache/restore@v4',
        '        with:',
        '          path: tmp',
        '          key: prefix-${{ github.run_id }}',
        '          restore-keys: prefix-',
      ].join('\n'),
    });
    const res = runCli(['static', '--root', dir, '--json']);
    const report = JSON.parse(res.stdout) as AuditReport;
    const ci03c = report.findings.filter((f) => f.id === 'CI-03c');
    expect(ci03c.map((f) => [f.fingerprint, f.severity])).toEqual([
      ['CI-03c:.github/workflows/cache.yml:jobs.build:id-bad-run-id', 'high'],
      ['CI-03c:.github/workflows/cache.yml:jobs.build:id-bad-sha', 'medium'],
    ]);
  });

  test('CI-04 flags sleeps/polls on paid >=8 vCPU, marks dynamic unverified_dynamic, ignores free/short retries', () => {
    const dir = makeDir('ci-audit-ci04-');
    writeFiles(dir, {
      '.github/workflows/soak.yml': [
        'name: Soak',
        'on: workflow_dispatch',
        'jobs:',
        '  paid_soak:',
        '    runs-on: ubicloud-standard-16',
        '    steps:',
        '      - id: idle-sleep',
        '        run: sleep 300',
        '  free_sleep:',
        '    runs-on: ubuntu-24.04',
        '    steps:',
        '      - id: ok-free',
        '        run: sleep 300',
        '  paid_retry:',
        '    runs-on: ubicloud-standard-8',
        '    steps:',
        '      - id: short-backoff',
        '        run: |',
        '          for try in 1 2 3; do',
        '            echo try && break || sleep $((try * 2))',
        '          done',
        '  dynamic_job:',
        '    runs-on: ${{ needs.plan.outputs.runner }}',
        '    steps:',
        '      - run: bun test',
      ].join('\n'),
    });
    const res = runCli(['static', '--root', dir, '--json']);
    const report = JSON.parse(res.stdout) as AuditReport;
    const ci04 = report.findings.filter((f) => f.id === 'CI-04');
    expect(ci04.map((f) => [f.fingerprint, f.severity, f.status])).toEqual([
      ['CI-04:.github/workflows/soak.yml:jobs.paid_soak:id-idle-sleep', 'high', 'open'],
      ['CI-04:.github/workflows/soak.yml:jobs.dynamic_job:dynamic-runner', 'info', 'unverified_dynamic'],
    ]);
    expect(report.counts.unverified).toBe(1);
  });

  test('CI-05 marks static paid runners as candidate only and returns not_applicable for private repos', () => {
    const dir = makeDir('ci-audit-ci05-');
    writeFiles(dir, {
      '.github/workflows/paid.yml': [
        'name: Paid',
        'on: workflow_dispatch',
        'jobs:',
        '  a:',
        '    runs-on: ubicloud-standard-8',
        '    steps: [{ run: echo a }]',
        '  b:',
        '    runs-on: ubuntu-latest-8-cores',
        '    steps: [{ run: echo b }]',
      ].join('\n'),
    });
    const pubRes = runCli(['static', '--root', dir, '--json']);
    const pubReport = JSON.parse(pubRes.stdout) as AuditReport;
    const ci05 = pubReport.findings.filter((f) => f.id === 'CI-05');
    expect(ci05.length).toBe(2);
    expect(ci05.every((f) => f.status === 'candidate')).toBe(true);
    expect(ci05[0]!.evidence).toContain('Candidate only (static)');

    writeFiles(dir, {
      '.gstack/ci-audit.json': JSON.stringify({ schema_version: 1, repo_visibility: 'private' }),
    });
    const privRes = runCli(['static', '--root', dir, '--json']);
    const privReport = JSON.parse(privRes.stdout) as AuditReport;
    expect(privReport.findings.filter((f) => f.id === 'CI-05')).toEqual([]);
    expect(privReport.checks.find((c) => c.id === 'CI-05')?.status).toBe('not_applicable');
  });

  test('CI-06 enforces PR concurrency with dynamic-expr, workflow_call, merge_group, deploy, and push controls', () => {
    const dir = makeDir('ci-audit-ci06-');
    writeFiles(dir, {
      '.github/workflows/missing-pr.yml': 'name: Bad\non: pull_request\njobs:\n  t:\n    runs-on: ubuntu-24.04\n    steps: [{ run: echo 1 }]\n',
      '.github/workflows/branchless-push.yml': 'name: Push\non: push\njobs:\n  t:\n    runs-on: ubuntu-24.04\n    steps: [{ run: echo 1 }]\n',
      '.github/workflows/dynamic-pr.yml': [
        'name: Dynamic',
        'on: [pull_request, push]',
        'concurrency:',
        '  group: dyn-${{ github.ref }}',
        "  cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
        'jobs:',
        '  t: { runs-on: ubuntu-24.04, steps: [{ run: echo 1 }] }',
      ].join('\n'),
      '.github/workflows/reusable.yml': 'name: Reusable\non: workflow_call\njobs:\n  t: { runs-on: ubuntu-24.04, steps: [{ run: echo 1 }] }\n',
      '.github/workflows/merge-queue.yml': 'name: MQ\non: merge_group\njobs:\n  t: { runs-on: ubuntu-24.04, steps: [{ run: echo 1 }] }\n',
      '.github/workflows/pr-closed.yml': 'name: Closed\non:\n  pull_request:\n    types: [closed]\njobs:\n  t: { runs-on: ubuntu-24.04, steps: [{ run: echo 1 }] }\n',
      '.github/workflows/deploy-protected.yml': [
        'name: Deploy release',
        'on: [pull_request, workflow_dispatch]',
        'concurrency:',
        '  group: deploy-prod',
        '  cancel-in-progress: false',
        'jobs:',
        '  deploy: { runs-on: ubuntu-24.04, environment: production, steps: [{ run: echo deploy }] }',
      ].join('\n'),
      '.github/workflows/pr-and-merge-group.yml': 'name: Both\non: [pull_request, merge_group]\njobs:\n  t: { runs-on: ubuntu-24.04, steps: [{ run: echo 1 }] }\n',
    });
    const res = runCli(['static', '--root', dir, '--json']);
    const report = JSON.parse(res.stdout) as AuditReport;
    const ci06 = report.findings.filter((f) => f.id === 'CI-06');
    expect(ci06.map((f) => [f.fingerprint, f.severity])).toEqual([
      ['CI-06:.github/workflows/missing-pr.yml:workflow', 'high'],
      ['CI-06:.github/workflows/pr-and-merge-group.yml:workflow', 'high'],
      ['CI-06:.github/workflows/branchless-push.yml:workflow:push', 'medium'],
    ]);
    const mqFinding = ci06.find((f) => f.file.includes('pr-and-merge-group.yml'))!;
    expect(mqFinding.recommendation).toContain("github.event_name == 'pull_request'");
  });

  test('CI-08 catches silent pagination caps and $0.00 error swallowing while excluding test/** and honest scripts', () => {
    const dir = makeDir('ci-audit-ci08-');
    writeFiles(dir, {
      'scripts/bad-cost.ts': [
        'export async function fetchBillingUsd(url: string): Promise<string> {',
        '  try {',
        '    const r = await fetch(url);',
        '    return await r.text();',
        '  } catch {',
        "    return '$0.00';",
        '  }',
        '}',
      ].join('\n'),
      'scripts/honest-history.ts': [
        'export function listRuns(client: any) {',
        '  let truncated = false;',
        '  for (let page = 1; page <= 20; page++) {',
        '    client.getJson("repos/o/r/actions/runs?page=" + page);',
        '    if (page === 20) truncated = true;',
        '  }',
        '  return { truncated };',
        '}',
      ].join('\n'),
      'test/ignored-cost.test.ts': [
        'export async function fakeBilling() {',
        '  try { await fetch("http://127.0.0.1"); } catch { return "$0.00"; }',
        '}',
      ].join('\n'),
    });
    const res = runCli(['static', '--root', dir, '--json']);
    const report = JSON.parse(res.stdout) as AuditReport;
    const ci08 = report.findings.filter((f) => f.id === 'CI-08');
    expect(ci08.map((f) => f.fingerprint)).toEqual([
      'CI-08:scripts/bad-cost.ts:silent-zero-fallback:fetchBillingUsd',
    ]);
  });

  test('CI-09a & CI-09c validate ephemeral VM defaults and 90-day billing-alert attestation', () => {
    const dir = makeDir('ci-audit-ci09-');
    writeFiles(dir, {
      'scripts/vm.sh': [
        '#!/usr/bin/env bash',
        'API="https://api.ubicloud.com"',
        'DEFAULT_SIZE="${UBI_SIZE:-standard-4}"',
        'GC_HOURS="${UBI_GC_HOURS:-4}"',
        'TTL_HOURS="${UBI_TTL_HOURS:-48}"',
      ].join('\n'),
      '.gstack/ci-audit.json': JSON.stringify({
        schema_version: 1,
        billing_alert: { provider: 'ubicloud', threshold_usd: 500, verified_at: '2026-06-01' },
      }),
    });
    const staleRes = runCli(['static', '--root', dir, '--today', '2026-12-04', '--json']);
    const staleReport = JSON.parse(staleRes.stdout) as AuditReport;
    expect(staleReport.findings.map((f) => f.fingerprint)).toEqual([
      'CI-09a:scripts/vm.sh:ttl-excessive:TTL_HOURS',
      'CI-09c:.gstack/ci-audit.json:billing-alert-stale',
    ]);

    writeFiles(dir, {
      'scripts/vm.sh': [
        '#!/usr/bin/env bash',
        'API="https://api.ubicloud.com"',
        'DEFAULT_SIZE="${UBI_SIZE:-standard-4}"',
        'GC_HOURS="${UBI_GC_HOURS:-4}"',
        'TTL_HOURS="${UBI_TTL_HOURS:-4}"',
      ].join('\n'),
      '.gstack/ci-audit.json': JSON.stringify({
        schema_version: 1,
        billing_alert: { provider: 'ubicloud', threshold_usd: 500, verified_at: '2026-11-15' },
      }),
    });
    const cleanRes = runCli(['static', '--root', dir, '--today', '2026-12-04', '--json']);
    const cleanReport = JSON.parse(cleanRes.stdout) as AuditReport;
    expect(cleanReport.findings).toEqual([]);
    expect(cleanReport.checks.find((c) => c.id === 'CI-09a')?.status).toBe('pass');
    expect(cleanReport.checks.find((c) => c.id === 'CI-09c')?.status).toBe('pass');
  });
});

describe('pre-fix retrospective replay fixture (depth-1 CI safe)', () => {
  test('replay catches CI-05, CI-06, CI-08, and CI-09a without relying on deep git history', () => {
    const res = runCli(['static', '--root', REPLAY_FIXTURE, '--no-waivers', '--json']);
    expect(res.status).toBe(0);
    const report = JSON.parse(res.stdout) as AuditReport;
    const fps = new Set(report.findings.map((f) => f.fingerprint));
    expect(fps.has('CI-06:.github/workflows/codex-hooks.yml:workflow')).toBe(true);
    expect(fps.has('CI-05:.github/workflows/paid-public.yml:jobs.linux:ubicloud-standard-8')).toBe(true);
    expect(fps.has('CI-08:scripts/lib/ci-history.ts:unpaginated-loop:listWorkflowRuns')).toBe(true);
    expect(fps.has('CI-08:scripts/lib/ci-history.ts:unpaginated-loop:listRunJobs')).toBe(true);
    expect(fps.has('CI-09a:scripts/ubicloud/ubi-runner.sh:default-size:DEFAULT_SIZE')).toBe(true);
    expect(fps.has('CI-09a:scripts/ubicloud/ubi-runner.sh:gc-disabled:GC_HOURS')).toBe(true);
  });
});

describe('diff --base mode, base-owned config, expired waivers, and shallow clone guard', () => {
  test('diff blocks new High findings, ignores PR self-waivers/threshold edits, restores expired waiver severity, and catches missing base ref', () => {
    const repo = makeDir('ci-audit-diff-');
    const git = initGitRepo(repo);
    writeFiles(repo, {
      '.github/workflows/base.yml': [
        'name: Base',
        'on: pull_request',
        'concurrency:',
        '  group: base-${{ github.event.pull_request.number || github.run_id }}',
        '  cancel-in-progress: true',
        'jobs:',
        '  ok: { runs-on: ubuntu-24.04, steps: [{ run: echo ok }] }',
      ].join('\n'),
      '.gstack/ci-audit.json': JSON.stringify({
        schema_version: 1,
        waivers: [
          {
            fingerprint: 'CI-01:.github/workflows/expired.yml:jobs.big:ubicloud-standard-32',
            reason: 'temporary benchmark',
            expires: '2026-10-01',
            approved_by: 'ops',
          },
          {
            fingerprint: 'CI-01:.github/workflows/waived.yml:jobs.big:ubicloud-standard-32',
            reason: 'active approved waiver',
            expires: '2027-06-01',
            approved_by: 'ops',
          },
        ],
      }),
    });
    git(['add', '.']);
    git(['commit', '-m', 'base commit']);
    git(['checkout', '-b', 'feature']);

    // 1. Active base waiver passes
    writeFiles(repo, {
      '.github/workflows/waived.yml': 'name: Waived\non: workflow_dispatch\njobs:\n  big: { runs-on: ubicloud-standard-32, timeout-minutes: 10, steps: [{ run: echo 1 }] }\n',
    });
    const activeWaiverRes = runCli(['diff', '--base', 'main', '--today', '2026-12-04', '--json', '--root', repo], { cwd: repo });
    expect(activeWaiverRes.status).toBe(0);
    const activeReport = JSON.parse(activeWaiverRes.stdout) as AuditReport;
    expect(activeReport.config_source).toBe('base_ref');
    expect(activeReport.waived_findings.length).toBe(1);

    // 2. Expired base waiver restores ORIGINAL high severity and fails exit 1
    writeFiles(repo, {
      '.github/workflows/expired.yml': 'name: Expired\non: workflow_dispatch\njobs:\n  big: { runs-on: ubicloud-standard-32, timeout-minutes: 10, steps: [{ run: echo 1 }] }\n',
    });
    const expRes = runCli(['diff', '--base', 'main', '--today', '2026-12-04', '--json', '--root', repo], { cwd: repo });
    expect(expRes.status).toBe(1);
    const expReport = JSON.parse(expRes.stdout) as AuditReport;
    const expFinding = expReport.findings.find((f) => f.file.includes('expired.yml'))!;
    expect(expFinding.severity).toBe('high');
    expect(expFinding.status).toBe('expired_waiver');
    expect(expReport.expired_waivers.length).toBe(1);
    expect(expReport.diff?.escape_hatch).toContain('waivers');

    // 3. PR attempts to self-waive AND raise thresholds in worktree .gstack/ci-audit.json -> ignored!
    writeFiles(repo, {
      '.gstack/ci-audit.json': JSON.stringify({
        schema_version: 1,
        thresholds: { premium_vcpu_min: 128 },
        waivers: [{ fingerprint: 'CI-01:.github/workflows/expired.yml:jobs.big:ubicloud-standard-32', reason: 'self-waive', expires: '2099-01-01' }],
      }),
    });
    const selfWaiveRes = runCli(['diff', '--base', 'main', '--today', '2026-12-04', '--json', '--root', repo], { cwd: repo });
    expect(selfWaiveRes.status).toBe(1);

    // 4. Missing base ref (shallow clone) exits 2 with CI_AUDIT_BASE_REF_MISSING and exact fetch command
    const missingRes = runCli(['diff', '--base', 'origin/nonexistent-branch', '--root', repo], { cwd: repo });
    expect(missingRes.status).toBe(2);
    expect(missingRes.stderr).toContain('CI_AUDIT_BASE_REF_MISSING');
    expect(missingRes.stderr).toContain('git fetch --no-tags --depth=1 origin refs/heads/nonexistent-branch:refs/remotes/origin/nonexistent-branch');

    // 5. --config refused in diff mode
    const cfgRes = runCli(['diff', '--base', 'main', '--config', '.gstack/ci-audit.json', '--root', repo], { cwd: repo });
    expect(cfgRes.status).toBe(2);
    expect(cfgRes.stderr).toContain('CI_AUDIT_USAGE');
  });
});

describe('bounded YAML, runs-on classification, stable fingerprints, exit codes, and public-safe redaction', () => {
  test('runs-on classifier resolves literal, matrix, include, and runtime_dynamic', () => {
    expect(classifyRunsOn('ubuntu-24.04')).toEqual({ kind: 'literal', raw: 'ubuntu-24.04', labels: ['ubuntu-24.04'], unresolved: false });
    expect(classifyRunsOn('${{ matrix.os }}', { os: ['ubuntu-24.04', 'macos-latest'], include: [{ os: 'ubicloud-standard-8' }] })).toEqual({
      kind: 'matrix',
      raw: '${{ matrix.os }}',
      labels: ['ubuntu-24.04', 'macos-latest', 'ubicloud-standard-8'],
      unresolved: false,
    });
    expect(classifyRunsOn('${{ needs.plan.outputs.runner }}')).toEqual({
      kind: 'runtime_dynamic',
      raw: '${{ needs.plan.outputs.runner }}',
      labels: [],
      unresolved: true,
    });
  });

  test('rejects YAML alias bombs and exits 4 (CI_AUDIT_INCOMPLETE) when 0 workflows parse', () => {
    const bomb = [
      'a: &a [1, 2, 3, 4]',
      'b: &b [*a, *a, *a, *a]',
      'c: &c [*b, *b, *b, *b]',
      'd: &d [*c, *c, *c, *c]',
      'e: &e [*d, *d, *d, *d]',
    ].join('\n');
    expect(() => parseWorkflowYaml('.github/workflows/bomb.yml', bomb)).toThrow(/alias bomb/i);

    const dir = makeDir('ci-audit-broken-');
    writeFiles(dir, { '.github/workflows/broken.yml': 'name: [unclosed\n' });
    const res = runCli(['static', '--root', dir, '--json']);
    expect(res.status).toBe(4);
    expect(res.stderr).toContain('CI_AUDIT_INCOMPLETE');
    const report = JSON.parse(res.stdout) as AuditReport;
    expect(report.status).toBe('incomplete');
    expect(report.workflows_parsed).toBe(0);

    const partialRes = runCli(['static', '--root', dir, '--allow-partial', '--json']);
    expect(partialRes.status).toBe(0);
  });

  test('fingerprints remain stable across line-number shifts', () => {
    const d1 = makeDir('ci-audit-fp1-');
    const d2 = makeDir('ci-audit-fp2-');
    const wfBody = 'name: Stable\non: pull_request\njobs:\n  a:\n    runs-on: ubicloud-premium-16\n    steps:\n      - name: Wait\n        run: sleep 120\n';
    const padding = Array.from({ length: 25 }, (_, i) => `# comment line ${i}`).join('\n') + '\n';
    writeFiles(d1, { '.github/workflows/a.yml': wfBody });
    writeFiles(d2, { '.github/workflows/a.yml': padding + wfBody });
    const r1 = JSON.parse(runCli(['static', '--root', d1, '--json']).stdout) as AuditReport;
    const r2 = JSON.parse(runCli(['static', '--root', d2, '--json']).stdout) as AuditReport;
    expect(r1.findings.map((f) => f.fingerprint)).toEqual(r2.findings.map((f) => f.fingerprint));
  });

  test('invalid subcommand/config exit 2; cache prune works; internal throw exits 70 with mode-0600 redacted log', async () => {
    const badSub = runCli(['nonexistent-verb']);
    expect(badSub.status).toBe(2);
    expect(badSub.stderr).toContain('CI_AUDIT_USAGE');
    expect(badSub.stdout).toBe('');

    const dir = makeDir('ci-audit-err-');
    writeFiles(dir, { '.gstack/ci-audit.json': JSON.stringify({ schema_version: 1, shell_hook: 'evil' }) });
    const badCfg = runCli(['static', '--root', dir]);
    expect(badCfg.status).toBe(2);
    expect(badCfg.stderr).toContain('CI_AUDIT_CONFIG_INVALID');

    // Internal error exit 70 + redacted trace under $GSTACK_STATE_ROOT/projects/<slug>/ci-audit/error-*.log
    const stateRoot = makeDir('ci-audit-state-');
    const prevState = process.env.GSTACK_STATE_ROOT;
    process.env.GSTACK_STATE_ROOT = stateRoot;
    const fakeSecret = ['ghp', 'k9m2p4q7r8s1t3v5w6x0y2z4a8b1c3d5e7f9'].join('_');
    let outBuf = '';
    let errBuf = '';
    try {
      const code = await ciAuditMain(['static', '--root', dir], {
        stdout: (s) => { outBuf += s; },
        stderr: (s) => { errBuf += s; },
        cwd: () => dir,
        onBeforeExecute: () => { throw new Error(`boom token=${fakeSecret}`); },
      });
      expect(code).toBe(70);
      expect(outBuf).toBe('');
      expect(errBuf).toContain('CI_AUDIT_INTERNAL');
      const match = errBuf.match(/redacted trace written to ([^)]+)/);
      expect(match).not.toBeNull();
      const logPath = match![1]!;
      expect(logPath.startsWith(stateRoot)).toBe(true);
      const logBody = fs.readFileSync(logPath, 'utf8');
      expect(logBody).not.toContain(fakeSecret);
      if (process.platform !== 'win32') {
        expect(fs.statSync(logPath).mode & 0o777).toBe(0o600);
      }
    } finally {
      if (prevState === undefined) delete process.env.GSTACK_STATE_ROOT;
      else process.env.GSTACK_STATE_ROOT = prevState;
    }
  });

  test('--public-safe escapes @mentions/HTML, strips paths, redacts tokens; text ends with CI_AUDIT: line; init-config and schema work', () => {
    const fakeTok = ['ghp', 'k9m2p4q7r8s1t3v5w6x0y2z4a8b1c3d5e7f9'].join('_');
    const fakeRepoPath = path.join(os.tmpdir(), 'fake-ci-audit-repo');
    const escaped = escapePublicMarkdown(`Contact @octocat <!-- hidden --> <script>x</script> ${fakeTok} ${fakeRepoPath}`, fakeRepoPath);
    expect(escaped).toContain('`@octocat`');
    expect(escaped).not.toContain('<!--');
    expect(escaped).not.toContain('<script>');
    expect(escaped).not.toContain(fakeTok);
    expect(escaped).toContain('[repo]');

    if (process.platform !== 'win32') {
      const symDir = makeDir('ci-audit-sym-');
      const realOut = path.join(symDir, 'real.txt');
      const linkOut = path.join(symDir, 'link.txt');
      fs.writeFileSync(realOut, 'initial');
      fs.symlinkSync(realOut, linkOut);
      const symRes = runCli(['static', '--root', symDir, '--out', linkOut]);
      expect(symRes.status).toBe(2);
      expect(symRes.stderr).toContain('CI_AUDIT_UNSAFE_OUTPUT_PATH');
    }

    const dir = makeDir('ci-audit-text-');
    const initRes = runCli(['init-config', '--root', dir]);
    expect(initRes.status).toBe(0);
    const initCfgPath = path.join(dir, '.gstack', 'ci-audit.json');
    expect(fs.existsSync(initCfgPath)).toBe(true);
    const initCfg = JSON.parse(fs.readFileSync(initCfgPath, 'utf8'));
    expect(initCfg.billing_alert?.verified_at).toBeUndefined();
    // Refuses overwrite without --force
    expect(runCli(['init-config', '--root', dir]).status).toBe(2);
    expect(runCli(['init-config', '--root', dir, '--force']).status).toBe(0);

    const schemaRes = runCli(['schema']);
    expect(schemaRes.status).toBe(0);
    expect(JSON.parse(schemaRes.stdout).schema_version).toBe(1);

    const textRes = runCli(['static', '--root', dir, '--public-safe']);
    expect(textRes.status).toBe(0);
    const lastLine = textRes.stdout.trim().split('\n').at(-1)!;
    expect(lastLine).toMatch(/^CI_AUDIT: status=pass critical=0 high=0 medium=0 unverified=0 coverage=static rates_as_of=\d{4}-\d{2}-\d{2}$/);
  });

  test('the standard install has it, disabled_skills keeps it out, and skill docs cover static, diff, run, and --billing-csv', () => {
    const registry = loadSkillPacks(ROOT);
    expect(registry.packs.core?.skills).toContain('ci-audit');
    expect(registry.packs.ops?.skills).not.toContain('ci-audit');
    expect(resolveSkillPacks({ packs: 'core', registry }).enabledSkills.has('ci-audit')).toBe(true);
    expect(resolveSkillPacks({ packs: 'core', disabled: 'ci-audit', registry }).enabledSkills.has('ci-audit')).toBe(false);
    const tmpl = fs.readFileSync(path.join(ROOT, 'ci-audit', 'SKILL.md.tmpl'), 'utf8');
    const fmMatch = tmpl.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    expect(fmMatch).not.toBeNull();
    const fm = Bun.YAML.parse(fmMatch![1]!) as { description?: string };
    const collapsedDesc = String(fm.description ?? '').replace(/\s+/g, ' ').trim();
    expect(collapsedDesc.length).toBeLessThanOrEqual(160);
    expect(tmpl).toContain('--billing-csv');
    expect(tmpl).toContain('gstack-ci-audit run');
  });
});

describe('review regression suite (pricing, diff parity, fail-closed parsing, redaction, check precision)', () => {
  test('inferFromPattern restores regex escapes and rates.json matches 2026 GitHub pricing', () => {
    const std60 = classifyRunnerLabel('ubicloud-standard-60');
    expect(std60.vcpus).toBe(60);
    expect(std60.provider).toBe('ubicloud');
    expect(std60.isPaidOnPublic).toBe(true);

    const prem60 = classifyRunnerLabel('ubicloud-premium-60');
    expect(prem60.vcpus).toBe(60);
    expect(prem60.isPremium).toBe(true);

    const u22 = classifyRunnerLabel('ubuntu-22.04-64-cores');
    expect(u22.vcpus).toBe(64);
    expect(u22.tier).toBe('larger');
    expect(u22.ratePerMinUsd).toBe(0.162);

    const w64 = classifyRunnerLabel('windows-latest-64-cores');
    expect(w64.vcpus).toBe(64);
    expect(w64.ratePerMinUsd).toBe(0.322);

    const u32 = classifyRunnerLabel('ubuntu-latest-32-cores');
    expect(u32.ratePerMinUsd).toBe(0.082);

    const custom64 = classifyRunnerLabel('custom-64cores');
    expect(custom64.vcpus).toBe(64);
    expect(custom64.tier).toBe('larger');
  });

  test('diff --base HEAD matches identically even past 500 scripts', () => {
    const repo = makeDir('ci-audit-many-scripts-');
    const git = initGitRepo(repo);
    const files: Record<string, string> = {
      '.github/workflows/ci.yml': [
        'name: CI',
        'on:',
        '  pull_request:',
        'concurrency:',
        '  group: ci-${{ github.event.pull_request.number || github.run_id }}',
        '  cancel-in-progress: true',
        'jobs:',
        '  check:',
        '    runs-on: ubuntu-24.04',
        '    steps:',
        '      - run: echo ok',
        '',
      ].join('\n'),
    };
    for (let i = 0; i < 520; i++) {
      const dir = i % 2 === 0 ? 'scripts' : 'lib';
      files[dir + '/s-' + String(i).padStart(4, '0') + '.ts'] = 'export const n = ' + i + ';\n';
    }
    writeFiles(repo, files);
    git(['add', '.']);
    git(['commit', '-m', 'seed 520 scripts']);

    const res = runCli(['diff', '--base', 'HEAD', '--json', '--root', repo], { cwd: repo });
    expect(res.status).toBe(0);
    const report = JSON.parse(res.stdout) as AuditReport;
    expect(report.diff?.new_findings).toEqual([]);
    expect(report.diff?.resolved_fingerprints).toEqual([]);
  });

  test('diff catches severity upgrade on identical fingerprint and fails closed on single unparseable workflow', () => {
    const repo = makeDir('ci-audit-sev-and-parse-');
    const git = initGitRepo(repo);
    writeFiles(repo, {
      '.github/workflows/good.yml': [
        'name: Good',
        'on:',
        '  pull_request:',
        'concurrency:',
        '  group: good-${{ github.event.pull_request.number || github.run_id }}',
        '  cancel-in-progress: true',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-24.04',
        '    steps:',
        '      - id: cache-step',
        '        uses: actions/cache@v4',
        '        with:',
        '          path: node_modules',
        '          key: deps-${{ github.sha }}',
        '',
      ].join('\n'),
      '.github/workflows/broken-later.yml': [
        'name: Later Broken',
        'on:',
        '  pull_request:',
        'jobs:',
        '  lint:',
        '    runs-on: ubuntu-24.04',
        '    steps:',
        '      - run: echo hi',
        '',
      ].join('\n'),
    });
    git(['add', '.']);
    git(['commit', '-m', 'base']);

    writeFiles(repo, {
      '.github/workflows/good.yml': [
        'name: Good',
        'on:',
        '  pull_request:',
        'concurrency:',
        '  group: good-${{ github.event.pull_request.number || github.run_id }}',
        '  cancel-in-progress: true',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-24.04',
        '    steps:',
        '      - id: cache-step',
        '        uses: actions/cache@v4',
        '        with:',
        '          path: node_modules',
        '          key: deps-${{ github.run_id }}',
        '',
      ].join('\n'),
    });
    const upgradeRes = runCli(['diff', '--base', 'HEAD', '--json', '--root', repo], { cwd: repo });
    expect(upgradeRes.status).toBe(1);
    const upgradeReport = JSON.parse(upgradeRes.stdout) as AuditReport;
    expect(upgradeReport.diff?.new_findings.some((f) => f.id === 'CI-03c' && f.severity === 'high')).toBe(true);
    expect(upgradeReport.diff?.resolved_fingerprints).toEqual([]);

    writeFiles(repo, { '.github/workflows/broken-later.yml': 'name: [unclosed\n' });
    const parseRes = runCli(['diff', '--base', 'HEAD', '--json', '--root', repo], { cwd: repo });
    expect(parseRes.status).toBe(4);
    const parseReport = JSON.parse(parseRes.stdout) as AuditReport;
    expect(parseReport.status).toBe('incomplete');
    expect(parseReport.workflows_failed.some((w) => w.file === '.github/workflows/broken-later.yml')).toBe(true);
    expect(parseReport.diff?.resolved_fingerprints).not.toContain('CI-06:.github/workflows/broken-later.yml:workflow');
  });

  test('--public-safe scrubs tokens, @mentions, and HTML in filenames/fingerprints and --out enforces 0600 on private reports', () => {
    const dir = makeDir('ci-audit-pub-priv-');
    const fakePat = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
    const wfName = '.github/workflows/ci-' + fakePat + '-@octocat.yml';
    writeFiles(dir, {
      [wfName]: [
        'name: Leak Check <img>',
        'on:',
        '  pull_request:',
        'jobs:',
        '  lint:',
        '    runs-on: ubuntu-24.04',
        '    steps:',
        '      - run: echo ok',
        '',
      ].join('\n'),
    });

    const pubJsonRes = runCli(['static', '--public-safe', '--json', '--root', dir]);
    expect(pubJsonRes.status).toBe(0);
    expect(pubJsonRes.stdout).not.toContain(fakePat);
    expect(pubJsonRes.stdout).not.toContain('<img>');
    expect(pubJsonRes.stdout).not.toContain('<REDACTED');
    expect(pubJsonRes.stdout).toContain('`@octocat`');

    const privOut = path.join(dir, 'private-report.json');
    const privRes = runCli(['static', '--json', '--root', dir, '--out', privOut]);
    expect(privRes.status).toBe(0);
    if (process.platform !== 'win32') {
      expect(fs.statSync(privOut).mode & 0o777).toBe(0o600);
    }

    const pubOutRes = runCli(['static', '--public-safe', '--json', '--root', dir, '--out', privOut]);
    expect(pubOutRes.status).toBe(0);
    if (process.platform !== 'win32') {
      expect(fs.statSync(privOut).mode & 0o777).toBe(0o600);
    }
  });

  test('relative --root works with .gstack/ci-audit.json, --no-config ignores worktree config, and oversized base config fails closed', () => {
    const parent = makeDir('ci-audit-relroot-');
    const repo = path.join(parent, 'subrepo');
    fs.mkdirSync(repo, { recursive: true });
    const git = initGitRepo(repo);

    writeFiles(repo, {
      '.github/workflows/ci.yml': [
        'name: CI',
        'on:',
        '  pull_request:',
        'concurrency:',
        '  group: ci-${{ github.event.pull_request.number || github.run_id }}',
        '  cancel-in-progress: true',
        'jobs:',
        '  big:',
        '    runs-on: ubuntu-latest-64-cores',
        '    steps:',
        '      - run: echo ok',
        '',
      ].join('\n'),
    });
    expect(runCli(['init-config', '--root', 'subrepo'], { cwd: parent }).status).toBe(0);

    const relRes = runCli(['static', '--json', '--root', 'subrepo'], { cwd: parent });
    expect(relRes.status).toBe(0);
    const relReport = JSON.parse(relRes.stdout) as AuditReport;
    expect(relReport.config_source).toBe('worktree');
    expect(relReport.findings.some((f) => f.fingerprint === 'CI-09c:.gstack/ci-audit.json:billing-alert-missing')).toBe(true);

    writeFiles(repo, {
      '.gstack/ci-audit.json': JSON.stringify({
        schema_version: 1,
        thresholds: { premium_vcpu_min: 128 },
        billing_alert: { provider: 'github-actions', threshold_usd: 500, verified_at: '2099-01-01' },
      }),
    });
    const futureRes = runCli(['static', '--json', '--root', 'subrepo', '--today', '2026-12-04'], { cwd: parent });
    expect(futureRes.status).toBe(0);
    const futureReport = JSON.parse(futureRes.stdout) as AuditReport;
    expect(futureReport.findings.some((f) => f.fingerprint === 'CI-09c:.gstack/ci-audit.json:billing-alert-future')).toBe(true);
    expect(futureReport.findings.some((f) => f.id === 'CI-01')).toBe(false);
    const noCfgRes = runCli(['static', '--no-config', '--json', '--root', 'subrepo'], { cwd: parent });
    expect(noCfgRes.status).toBe(0);
    const noCfgReport = JSON.parse(noCfgRes.stdout) as AuditReport;
    expect(noCfgReport.config_source).toBe('none');
    expect(noCfgReport.findings.some((f) => f.id === 'CI-01')).toBe(true);

    writeFiles(repo, {
      '.gstack/ci-audit.json': JSON.stringify({ schema_version: 1, waivers: [{ fingerprint: 'x', reason: 'a'.repeat(300_000) }] }),
    });
    git(['add', '.']);
    git(['commit', '-m', 'oversize base config']);
    const oversizeRes = runCli(['diff', '--base', 'HEAD', '--json', '--root', repo], { cwd: repo });
    expect(oversizeRes.status).toBe(2);
    expect(oversizeRes.stderr).toContain('CI_AUDIT_CONFIG_INVALID');
  });

  test('CI-06 rejects non-cancelling run_id groups, CI-08 handles single-run vs per_page=100, CI-03c handles literal $(date) and sha+hashFiles', () => {
    const dir = makeDir('ci-audit-precision-');
    writeFiles(dir, {
      '.github/workflows/checks.yml': [
        'name: Precision',
        'on:',
        '  pull_request:',
        'concurrency:',
        '  group: ci-${{ github.run_id }}',
        '  cancel-in-progress: true',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-24.04',
        '    steps:',
        '      - id: literal-date',
        '        uses: actions/cache@v4',
        '        with:',
        '          path: a',
        '          key: literal-$(date +%Y%m%d)',
        '      - id: sha-and-hash',
        '        uses: actions/cache@v4',
        '        with:',
        '          path: b',
        '          key: deps-${{ hashFiles(\'bun.lock\') }}-${{ github.sha }}',
        '      - id: fallback-sha',
        '        uses: actions/cache@v4',
        '        with:',
        '          path: c',
        '          key: deps-${{ hashFiles(\'bun.lock\') || github.sha }}',
        '',
      ].join('\n'),
      'scripts/api-checks.sh': [
        '#!/usr/bin/env bash',
        'fetch_single() {',
        '  gh api repos/org/repo/actions/runs/12345',
        '}',
        'fetch_collection_bug() {',
        '  gh api "repos/org/repo/actions/runs?per_page=100"',
        '}',
        '',
      ].join('\n'),
    });

    const res = runCli(['static', '--json', '--root', dir]);
    expect(res.status).toBe(0);
    const report = JSON.parse(res.stdout) as AuditReport;

    expect(report.findings.some((f) => f.id === 'CI-06' && f.file === '.github/workflows/checks.yml')).toBe(true);
    const c3 = report.findings.filter((f) => f.id === 'CI-03c');
    expect(c3.map((f) => f.fingerprint)).toEqual(['CI-03c:.github/workflows/checks.yml:jobs.build:id-sha-and-hash']);
    expect(c3[0]!.severity).toBe('medium');
    const c8 = report.findings.filter((f) => f.id === 'CI-08');
    expect(c8.map((f) => f.fingerprint)).toEqual(['CI-08:scripts/api-checks.sh:unpaginated-gh:fetch_collection_bug']);
  });

  test('round-2 regressions: --public-safe stderr, duplicate steps, push-vs-PR CI-06 waiver, mixed matrix, run_attempt, actions/artifacts, oversize script, dynamic downgrade', () => {
    const dir = makeDir('ci-audit-r2-');
    const missingCfg = path.join(dir, 'missing-config.json');
    const errRes = runCli(['static', '--public-safe', '--root', dir, '--config', missingCfg]);
    expect(errRes.status).toBe(2);
    expect(errRes.stderr).not.toContain(dir);
    expect(errRes.stderr).toContain('[repo]');

    const mixed = classifyRunsOn('${{ matrix.os }}', { os: ['ubuntu-latest', '${{ inputs.custom_runner }}'] });
    expect(mixed.labels).toContain('ubuntu-latest');
    expect(mixed.unresolved).toBe(true);
    const quoted = classifyRunsOn("${{ 'ubicloud-premium-32' }}");
    expect(quoted.labels).toContain('ubicloud-premium-32');
    expect(quoted.unresolved).toBe(true);

    writeFiles(dir, {
      '.github/workflows/r2.yml': [
        'name: R2 Checks',
        'on:',
        '  pull_request:',
        'concurrency:',
        '  group: r2-${{ github.event.pull_request.number || github.run_id }}',
        '  cancel-in-progress: ${{ github.event.pull_request.number == null }}',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-24.04',
        '    steps:',
        '      - name: Save cache',
        '        uses: actions/cache@v4',
        '        with:',
        '          path: a',
        '          key: a-${{ github.run_id }}',
        '      - name: Save cache',
        '        uses: actions/cache@v4',
        '        with:',
        '          path: b',
        '          key: b-${{ github.run_id }}',
        '      - id: attempt-cache',
        '        uses: actions/cache@v4',
        '        with:',
        '          path: c',
        '          key: deps-${{ hashFiles(\'bun.lock\') }}-${{ github.run_attempt }}',
        '',
      ].join('\n'),
      'scripts/list-artifacts.sh': [
        '#!/usr/bin/env bash',
        'list_art() {',
        '  gh api repos/org/repo/actions/artifacts',
        '}',
        'list_wf() {',
        '  gh api repos/org/repo/actions/workflows',
        '}',
        '',
      ].join('\n'),
    });
    const r2Res = runCli(['static', '--json', '--root', dir]);
    expect(r2Res.status).toBe(0);
    const r2Report = JSON.parse(r2Res.stdout) as AuditReport;
    const c3Fps = r2Report.findings.filter((f) => f.id === 'CI-03c').map((f) => f.fingerprint).sort();
    expect(c3Fps).toEqual([
      'CI-03c:.github/workflows/r2.yml:jobs.build:name-save-cache',
      'CI-03c:.github/workflows/r2.yml:jobs.build:name-save-cache#2',
    ]);
    expect(r2Report.findings.some((f) => f.id === 'CI-06' && f.file === '.github/workflows/r2.yml')).toBe(true);
    const c8Fps = r2Report.findings.filter((f) => f.id === 'CI-08').map((f) => f.fingerprint).sort();
    expect(c8Fps).toEqual([
      'CI-08:scripts/list-artifacts.sh:unpaginated-gh:list_art',
      'CI-08:scripts/list-artifacts.sh:unpaginated-gh:list_wf',
    ]);

    const repo = makeDir('ci-audit-r2-git-');
    const git = initGitRepo(repo);
    writeFiles(repo, {
      '.gstack/ci-audit.json': JSON.stringify({
        schema_version: 1,
        waivers: [{ fingerprint: 'CI-06:.github/workflows/push.yml:workflow:push', check: 'CI-06', reason: 'feature push ok', expires: '2028-01-01' }],
      }),
      '.github/workflows/push.yml': [
        'name: Push WF',
        'on:',
        '  push:',
        '    branches: [feature/*]',
        'jobs:',
        '  big:',
        '    runs-on: ubicloud-premium-32',
        '    steps:',
        '      - run: echo ok',
        '',
      ].join('\n'),
    });
    git(['add', '.']);
    git(['commit', '-m', 'base']);

    writeFiles(repo, {
      '.github/workflows/push.yml': [
        'name: Push WF',
        'on:',
        '  pull_request:',
        '  push:',
        '    branches: [feature/*]',
        'jobs:',
        '  big:',
        '    runs-on: ${{ vars.RUNNER }}',
        '    steps:',
        '      - run: echo ok',
        '',
      ].join('\n'),
    });
    const diffRes = runCli(['diff', '--base', 'HEAD', '--json', '--root', repo], { cwd: repo });
    expect(diffRes.status).toBe(4);
    const diffReport = JSON.parse(diffRes.stdout) as AuditReport;
    expect(diffReport.status).toBe('incomplete');
    expect(diffReport.diff?.new_findings.some((f) => f.fingerprint === 'CI-06:.github/workflows/push.yml:workflow' && f.severity === 'high')).toBe(true);
    expect(diffReport.diff?.resolved_fingerprints).not.toContain('CI-01:.github/workflows/push.yml:jobs.big:ubicloud-premium-32');

    const bigDir = makeDir('ci-audit-bigscript-');
    writeFiles(bigDir, {
      'scripts/huge.ts': '// ' + 'x'.repeat(530_000) + '\n',
    });
    const bigRes = runCli(['static', '--json', '--root', bigDir]);
    expect(bigRes.status).toBe(4);
    expect((JSON.parse(bigRes.stdout) as AuditReport).status).toBe('incomplete');
  });

  test('round-3 regressions: gitignored bin binary skip, no --no-lazy-fetch, waived sha->run_id upgrade, nested symlinks, trigger-matched CI-06, matrix.exclude, shell comment sleep, reusable anchors', () => {
    // 1. Gitignored compiled binary in bin/ (>512KB) does NOT trigger exit 4 (both gitignored and binary non-shebang)
    const binRepo = makeDir('ci-audit-bin-ignore-');
    const binGit = initGitRepo(binRepo);
    writeFiles(binRepo, {
      '.gitignore': 'bin/compiled-tool\n',
      '.github/workflows/ok.yml': [
        'name: OK',
        'on: workflow_dispatch',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-24.04',
        '    steps:',
        '      - run: echo ok',
        '',
      ].join('\n'),
      'bin/real-script': '#!/usr/bin/env bash\necho ok\n',
    });
    binGit(['add', '.']);
    binGit(['commit', '-m', 'base']);
    // Write >1MB ELF-like binary (both gitignored and an untracked compiled binary in bin/)
    const fakeBin = Buffer.alloc(1_100_000, 0);
    fakeBin.write('\x7fELF', 0, 'binary');
    fs.writeFileSync(path.join(binRepo, 'bin', 'compiled-tool'), fakeBin);
    fs.writeFileSync(path.join(binRepo, 'bin', 'untracked-go-bin'), fakeBin);
    expect(runCli(['static', '--json', '--root', binRepo], { cwd: binRepo }).status).toBe(0);
    expect(runCli(['diff', '--base', 'HEAD', '--json', '--root', binRepo], { cwd: binRepo }).status).toBe(0);

    // 2. Base waiver on CI-03c :sha (medium) does NOT silence upgrade to github.run_id (high)
    const wavRepo = makeDir('ci-audit-r3-waiver-');
    const wavGit = initGitRepo(wavRepo);
    writeFiles(wavRepo, {
      '.gstack/ci-audit.json': JSON.stringify({
        schema_version: 1,
        waivers: [{ fingerprint: 'CI-03c:.github/workflows/c.yml:jobs.build:id-cache-step', check: 'CI-03c', reason: 'legacy sha cache', expires: '2028-01-01' }],
      }),
      '.github/workflows/c.yml': [
        'name: Cache',
        'on: workflow_dispatch',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-24.04',
        '    steps:',
        '      - id: cache-step',
        '        uses: actions/cache@v4',
        '        with:',
        '          path: node_modules',
        '          key: deps-${{ github.sha }}',
        '',
      ].join('\n'),
    });
    wavGit(['add', '.']);
    wavGit(['commit', '-m', 'base sha']);
    writeFiles(wavRepo, {
      '.github/workflows/c.yml': [
        'name: Cache',
        'on: workflow_dispatch',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-24.04',
        '    steps:',
        '      - id: cache-step',
        '        uses: actions/cache@v4',
        '        with:',
        '          path: node_modules',
        '          key: deps-${{ github.run_id }}',
        '',
      ].join('\n'),
    });
    const wavDiff = runCli(['diff', '--base', 'HEAD', '--json', '--root', wavRepo], { cwd: wavRepo });
    expect(wavDiff.status).toBe(1);
    const wavReport = JSON.parse(wavDiff.stdout) as AuditReport;
    expect(wavReport.diff?.new_findings.some((f) => f.id === 'CI-03c' && f.severity === 'high')).toBe(true);

    // 3. Nested script symlink marks static/diff incomplete (exit 4) instead of silently vanishing (POSIX)
    if (process.platform !== 'win32') {
      const symDir = makeDir('ci-audit-r3-symlink-');
      writeFiles(symDir, {
        'outside-helper.sh': '#!/usr/bin/env bash\necho ok\n',
        'scripts/ok.sh': '#!/usr/bin/env bash\necho ok\n',
      });
      fs.symlinkSync(path.join(symDir, 'outside-helper.sh'), path.join(symDir, 'scripts', 'linked.sh'));
      const symRes = runCli(['static', '--json', '--root', symDir]);
      expect(symRes.status).toBe(4);
      expect((JSON.parse(symRes.stdout) as AuditReport).status).toBe('incomplete');

      // Only a link to a scanned script beside it hides nothing: without git, in the working tree and at a ref
      writeFiles(symDir, { 'bin/payload': 'sleep 1\n', 'scripts/tmp/ok.sh': '#!/usr/bin/env bash\necho ok\n', 'other/sub/keep': '', 'other/ok.sh': 'sleep 1\n' });
      const relink = (target: string, link = 'scripts/linked.sh') => {
        for (const name of ['scripts/linked.sh', 'bin/linked']) fs.rmSync(path.join(symDir, name), { force: true });
        fs.symlinkSync(target, path.join(symDir, link));
      };
      relink('ok.sh');
      expect(runCli(['static', '--json', '--root', symDir]).status).toBe(0);
      fs.symlinkSync('../other/sub', path.join(symDir, 'scripts', 'd'));
      const symGit = initGitRepo(symDir);
      for (const [target, link, status] of [
        ['ok.sh', undefined, 0], ['/tmp/ok.sh', undefined, 4], ['d/../ok.sh', undefined, 4], ['../bin/payload', undefined, 4], ['payload', 'bin/linked', 4], ['gone.sh', undefined, 4],
      ] as const) {
        relink(target, link);
        symGit(['add', '-A']);
        symGit(['commit', '-m', 'linked']);
        expect(runCli(['static', '--json', '--root', symDir]).status, `static ${target}`).toBe(status);
        expect(runCli(['diff', '--base', 'HEAD', '--json', '--root', symDir]).status, `diff ${target}`).toBe(status);
      }
    }

    // 4. CI-06 event-matched cancellation, matrix.exclude, shell comment sleep, and reusable YAML anchors
    const checkDir = makeDir('ci-audit-r3-checks-');
    writeFiles(checkDir, {
      '.github/workflows/pr-target-mismatch.yml': [
        'name: PR Target Mismatch',
        'on:',
        '  pull_request_target:',
        'concurrency:',
        '  group: prt-${{ github.event.pull_request.number || github.run_id }}',
        "  cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
        'jobs:',
        '  t:',
        '    runs-on: ubuntu-24.04',
        '    steps: [{ run: echo ok }]',
        '',
      ].join('\n'),
      '.github/workflows/matrix-exclude-and-comment.yml': [
        'name: Matrix Exclude And Comment',
        'on: workflow_dispatch',
        'x-s1: &s1 { run: echo 1 }',
        'x-s2: &s2 { run: echo 2 }',
        'x-s3: &s3 { run: echo 3 }',
        'x-s4: &s4 { run: echo 4 }',
        'jobs:',
        '  build:',
        '    strategy:',
        '      matrix:',
        '        runner: [ubuntu-24.04, ubuntu-latest-64-cores]',
        '        exclude:',
        '          - runner: ubuntu-latest-64-cores',
        '    runs-on: ${{ matrix.runner }}',
        '    steps:',
        '      - *s1',
        '      - *s2',
        '      - *s3',
        '      - *s4',
        '      - *s1',
        '      - *s2',
        '      - *s3',
        '      - *s4',
        '      - *s1',
        '      - *s2',
        '      - *s3',
        '      - *s4',
        '  commented_sleep:',
        '    runs-on: ubicloud-standard-16',
        '    steps:',
        '      - run: |',
        '          # previously: sleep 60',
        '          make all # sleep 120',
        '',
      ].join('\n'),
    });
    const chkRes = runCli(['static', '--json', '--root', checkDir]);
    expect(chkRes.status).toBe(0);
    const chkReport = JSON.parse(chkRes.stdout) as AuditReport;
    expect(chkReport.workflows_parsed).toBe(2);
    expect(chkReport.findings.some((f) => f.id === 'CI-06' && f.file === '.github/workflows/pr-target-mismatch.yml')).toBe(true);
    expect(chkReport.findings.some((f) => f.id === 'CI-01')).toBe(false);
    expect(chkReport.findings.some((f) => f.id === 'CI-04')).toBe(false);

    // 5. Offline git flags omit --no-lazy-fetch so git < 2.44 works cleanly (uses GIT_NO_LAZY_FETCH=1 env var)
    const cfgSrc = fs.readFileSync(path.join(ROOT, 'lib', 'ci-audit', 'config.ts'), 'utf8');
    expect(cfgSrc).not.toContain("'--no-lazy-fetch'");
    expect(cfgSrc).toContain("GIT_NO_LAZY_FETCH: '1'");

    // 6. Missing local base blob (partial-clone BAD size in git ls-tree -l) marks diff incomplete instead of silently dropping file
    const badBlobRepo = makeDir('ci-audit-bad-blob-');
    const badGit = initGitRepo(badBlobRepo);
    writeFiles(badBlobRepo, {
      '.github/workflows/missing-base.yml': [
        'name: Missing Base',
        'on: workflow_dispatch',
        'jobs:',
        '  t:',
        '    runs-on: ubuntu-24.04',
        '    steps: [{ run: echo ok }]',
        '',
      ].join('\n'),
    });
    badGit(['add', '.']);
    badGit(['commit', '-m', 'seed']);
    const oidOut = spawnSync('git', ['-C', badBlobRepo, 'rev-parse', 'HEAD:.github/workflows/missing-base.yml'], { encoding: 'utf8', timeout: 10_000 });
    const blobOid = oidOut.stdout.trim();
    const looseObj = path.join(badBlobRepo, '.git', 'objects', blobOid.slice(0, 2), blobOid.slice(2));
    if (fs.existsSync(looseObj)) {
      fs.chmodSync(looseObj, 0o600);
      fs.unlinkSync(looseObj);
      const badRes = runCli(['diff', '--base', 'HEAD', '--json', '--root', badBlobRepo], { cwd: badBlobRepo });
      expect(badRes.status).toBe(4);
      const badReport = JSON.parse(badRes.stdout) as AuditReport;
      expect(badReport.status).toBe('incomplete');
      expect(badReport.workflows_failed.some((w) => w.file.includes('.github/workflows/missing-base.yml'))).toBe(true);
    }
  });
});

describe('PR 2 folded hardening suite (all 12 deferred outside-voice items + 3 notes)', () => {
  test('item 1 & 3: OFFLINE_GIT_FLAGS disables core.fsmonitor and diff pins resolved base commit OID', async () => {
    const { OFFLINE_GIT_FLAGS } = await import('../lib/ci-audit/config');
    expect(OFFLINE_GIT_FLAGS).toContain('-c');
    expect(OFFLINE_GIT_FLAGS).toContain('core.fsmonitor=false');

    const repo = makeDir('ci-audit-pin-oid-');
    const git = initGitRepo(repo);
    writeFiles(repo, {
      '.github/workflows/ci.yml': 'name: CI\non: workflow_dispatch\njobs:\n  a: { runs-on: ubuntu-24.04, steps: [{ run: echo ok }] }\n',
    });
    git(['add', '.']);
    git(['commit', '-m', 'base']);
    const diffRes = runCli(['diff', '--base', 'HEAD', '--json', '--root', repo], { cwd: repo });
    expect(diffRes.status).toBe(0);
    expect((JSON.parse(diffRes.stdout) as AuditReport).base_ref).toBe('HEAD');
  });

  test('item 2: sparse checkout omitting .github/workflows exits 4 incomplete instead of treating workflows as deleted', () => {
    const repo = makeDir('ci-audit-sparse-');
    const git = initGitRepo(repo);
    writeFiles(repo, {
      'README.md': '# hi\n',
      '.github/workflows/ci.yml': 'name: CI\non: pull_request\njobs:\n  a: { runs-on: ubicloud-premium-32, steps: [{ run: echo hi }] }\n',
    });
    git(['add', '.']);
    git(['commit', '-m', 'seed']);
    // Simulate sparse-checkout skip-worktree omission on the workflow file
    git(['update-index', '--skip-worktree', '.github/workflows/ci.yml']);
    fs.rmSync(path.join(repo, '.github', 'workflows', 'ci.yml'));

    const res = runCli(['diff', '--base', 'HEAD', '--json', '--root', repo], { cwd: repo });
    expect(res.status).toBe(4);
    const report = JSON.parse(res.stdout) as AuditReport;
    expect(report.status).toBe('incomplete');
    expect(report.workflows_failed.some((w) => w.file === '.github/workflows/ci.yml' && /sparse checkout/i.test(w.error))).toBe(true);
    expect(report.diff?.resolved_fingerprints).toEqual([]);
  });

  test('item 4: tracked extensionless binary >512 KiB under bin/ is skipped consistently in both worktree and base ref', () => {
    const repo = makeDir('ci-audit-big-bin-');
    const git = initGitRepo(repo);
    writeFiles(repo, {
      '.github/workflows/ci.yml': 'name: CI\non: workflow_dispatch\njobs:\n  ok: { runs-on: ubuntu-24.04, steps: [{ run: echo ok }] }\n',
    });
    fs.mkdirSync(path.join(repo, 'bin'), { recursive: true });
    const elfHeader = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x00, 0x00, 0x00]);
    const bigBin = Buffer.concat([elfHeader, Buffer.alloc(600 * 1024, 0x00)]);
    fs.writeFileSync(path.join(repo, 'bin', 'compiled-tool'), bigBin);
    git(['add', '.']);
    git(['commit', '-m', 'add tracked large binary under bin/']);

    const diffRes = runCli(['diff', '--base', 'HEAD', '--json', '--root', repo], { cwd: repo });
    expect(diffRes.status).toBe(0);
    const report = JSON.parse(diffRes.stdout) as AuditReport;
    expect(report.status).toBe('pass');
  });

  test('item 5: runs-on comparison operands do not false-positive CI-01 on free workflows', () => {
    const cls1 = classifyRunsOn("${{ inputs.profile == 'ubicloud-premium-32' && 'ubuntu-24.04' || 'ubuntu-latest' }}");
    expect(cls1.labels).not.toContain('ubicloud-premium-32');
    expect(cls1.labels).toContain('ubuntu-24.04');
    expect(cls1.labels).toContain('ubuntu-latest');

    const cls2 = classifyRunsOn("${{ contains(github.event.pull_request.labels.*.name, 'ubicloud-premium-60') && 'ubuntu-24.04' }}");
    expect(cls2.labels).not.toContain('ubicloud-premium-60');
    expect(cls2.labels).toContain('ubuntu-24.04');

    const cls3 = classifyRunsOn("${{ vars.USE_PREMIUM == 'true' && 'ubicloud-premium-16' || 'ubuntu-24.04' }}");
    expect(cls3.labels).toContain('ubicloud-premium-16');
    expect(cls3.labels).toContain('ubuntu-24.04');
  });

  test('item 6: CI-09c applies to private repos using standard GitHub-hosted runners', () => {
    const dir = makeDir('ci-audit-priv-09c-');
    writeFiles(dir, {
      '.gstack/ci-audit.json': JSON.stringify({ schema_version: 1, repo_visibility: 'private' }),
      '.github/workflows/ci.yml': 'name: CI\non: workflow_dispatch\njobs:\n  test: { runs-on: ubuntu-latest, steps: [{ run: echo hi }] }\n',
    });
    const report = JSON.parse(runCli(['static', '--root', dir, '--json']).stdout) as AuditReport;
    const ci09c = report.checks.find((c) => c.id === 'CI-09c')!;
    expect(ci09c.status).toBe('findings');
    expect(report.findings.some((f) => f.id === 'CI-09c')).toBe(true);
  });

  test('item 7: duplicate unpaginated calls in the same function keep distinct occurrence fingerprints (#2)', () => {
    const repo = makeDir('ci-audit-dup-ci08-');
    const git = initGitRepo(repo);
    writeFiles(repo, {
      '.github/workflows/ci.yml': 'name: CI\non: workflow_dispatch\njobs:\n  ok: { runs-on: ubuntu-24.04, steps: [{ run: echo ok }] }\n',
      'scripts/fetch.ts': [
        'export function syncAll(c: any) {',
        '  for (let page = 1; page <= 5; page++) { c.getJson(`repos/o/r/actions/runs?page=${page}`); }',
        '}',
      ].join('\n'),
    });
    git(['add', '.']);
    git(['commit', '-m', 'base with 1 unpaginated loop']);

    writeFiles(repo, {
      'scripts/fetch.ts': [
        'export function syncAll(c: any) {',
        '  for (let page = 1; page <= 5; page++) { c.getJson(`repos/o/r/actions/runs?page=${page}`); }',
        '  for (let page = 1; page <= 5; page++) { c.getJson(`repos/o/r/actions/runs/1/jobs?page=${page}`); }',
        '}',
      ].join('\n'),
    });
    const res = runCli(['diff', '--base', 'HEAD', '--json', '--root', repo], { cwd: repo });
    expect(res.status).toBe(1);
    const report = JSON.parse(res.stdout) as AuditReport;
    expect(report.diff?.new_findings.some((f) => f.fingerprint === 'CI-08:scripts/fetch.ts:unpaginated-loop:syncAll#2')).toBe(true);
  });

  test('items 8 & 9: CI-04 catches unbounded until/sleep loops and ignores quoted log echo sleep/gh run watch', () => {
    const dir = makeDir('ci-audit-ci04-hardening-');
    writeFiles(dir, {
      '.github/workflows/ci04.yml': [
        'name: CI04 Hardening',
        'on: workflow_dispatch',
        'jobs:',
        '  unbounded_poll:',
        '    runs-on: ubicloud-standard-16',
        '    steps:',
        '      - id: poll',
        '        run: until curl -sf http://localhost:8080/health; do sleep 5; done',
        '  bounded_retry:',
        '    runs-on: ubicloud-standard-16',
        '    steps:',
        '      - id: retry',
        '        run: |',
        '          i=0',
        '          until curl -sf http://localhost:8080/health || [ "$i" -ge 5 ]; do i=$((i + 1)); sleep 2; done',
        '  quoted_echo:',
        '    runs-on: ubicloud-standard-16',
        '    steps:',
        '      - id: log',
        '        run: |',
        '          echo "sleep 120"',
        "          printf 'run gh run watch to follow\\n'",
        '',
      ].join('\n'),
    });
    const report = JSON.parse(runCli(['static', '--root', dir, '--json']).stdout) as AuditReport;
    const ci04 = report.findings.filter((f) => f.id === 'CI-04');
    expect(ci04.some((f) => f.fingerprint.includes('jobs.unbounded_poll:id-poll'))).toBe(true);
    expect(ci04.some((f) => f.fingerprint.includes('jobs.bounded_retry'))).toBe(false);
    expect(ci04.some((f) => f.fingerprint.includes('jobs.quoted_echo'))).toBe(false);
  });

  test('items 10 & 11: CI-06 accepts startsWith(github.ref, refs/pull/) and tailors pull_request_target snippet', () => {
    const dir = makeDir('ci-audit-ci06-hardening-');
    writeFiles(dir, {
      '.github/workflows/startswith.yml': [
        'name: StartsWith',
        'on:',
        '  pull_request:',
        '  push:',
        '    branches: [main]',
        'concurrency:',
        '  group: sw-${{ github.event.pull_request.number || github.run_id }}',
        "  cancel-in-progress: ${{ startsWith(github.ref, 'refs/pull/') }}",
        'jobs:',
        '  ok: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo ok }] }',
      ].join('\n'),
      '.github/workflows/prt.yml': [
        'name: PR Target',
        'on:',
        '  pull_request_target:',
        '  push:',
        '    branches: [main]',
        'jobs:',
        '  ok: { runs-on: ubuntu-24.04, steps: [{ run: echo ok }] }',
      ].join('\n'),
    });
    const report = JSON.parse(runCli(['static', '--root', dir, '--json']).stdout) as AuditReport;
    expect(report.findings.some((f) => f.file.includes('startswith.yml'))).toBe(false);
    const prt = report.findings.find((f) => f.file.includes('prt.yml') && f.id === 'CI-06')!;
    expect(prt).toBeDefined();
    expect(prt.recommendation).toContain("github.event_name == 'pull_request_target'");
  });

  test('notes: plain run: | globs do not trip alias check, job rename + dynamic downgrade fails incomplete, and code-span @mentions stay intact', () => {
    const globYaml = [
      'name: Globs',
      'on: workflow_dispatch',
      'jobs:',
      '  build:',
      '    runs-on: ubuntu-24.04',
      '    steps:',
      '      - run: |',
      ...Array.from({ length: 20 }, (_, i) => `          echo *linux-${i}*`),
      '',
    ].join('\n');
    expect(() => parseWorkflowYaml('.github/workflows/globs.yml', globYaml)).not.toThrow();

    expect(escapePublicMarkdown('See `@octocat` and ping @alice')).toBe('See `@octocat` and ping `@alice`');

    const repo = makeDir('ci-audit-rename-dyn-');
    const git = initGitRepo(repo);
    writeFiles(repo, {
      '.github/workflows/w.yml': 'name: W\non: workflow_dispatch\njobs:\n  old_job: { runs-on: ubicloud-premium-32, steps: [{ run: echo hi }] }\n',
    });
    git(['add', '.']);
    git(['commit', '-m', 'base fixed premium']);
    writeFiles(repo, {
      '.github/workflows/w.yml': 'name: W\non: workflow_dispatch\njobs:\n  renamed_job: { runs-on: ${{ vars.RUNNER }}, steps: [{ run: echo hi }] }\n',
    });
    const res = runCli(['diff', '--base', 'HEAD', '--json', '--root', repo], { cwd: repo });
    expect(res.status).toBe(4);
  });

  test('CI-04 handles unbalanced apostrophes in heredocs, chained sleeps, and exec/wrapper prefixes without false positives', () => {
    const mkStep = (run: string) => ({ index: 0, stableId: 's0', run });

    // Unbalanced apostrophe in heredoc body must NOT desync quote masking before sleep 3600
    expect(detectSoakInStep(mkStep([
      "cat <<'EOF' > note.txt",
      "Don't forget! It's a release check.",
      'EOF',
      'sleep 3600',
    ].join('\n')), 60)).toContain('sleep 3600');

    // Tab-indented <<- heredoc with unbalanced apostrophe
    expect(detectSoakInStep(mkStep([
      "if true; then",
      "\tcat <<-'END_DOC'",
      "\tcan't skip this",
      "\tEND_DOC",
      "\tsleep 3600",
      'fi',
    ].join('\n')), 60)).toContain('sleep 3600');

    // Arithmetic left-shift << must NOT be mistaken for a heredoc
    expect(detectSoakInStep(mkStep('x=$((1 << 4))\nsleep 3600'), 60)).toContain('sleep 3600');

    // ANSI-C $'...' and backslash-escaped apostrophe must NOT desync quote masking
    expect(detectSoakInStep(mkStep("echo $'don\\'t stop'; sleep 3600"), 60)).toContain('sleep 3600');
    expect(detectSoakInStep(mkStep("echo it\\'s ok; sleep 3600"), 60)).toContain('sleep 3600');

    // Chained sleeps (separator must not be consumed by earlier short sleep)
    expect(detectSoakInStep(mkStep('sleep 1; sleep 3600'), 60)).toContain('sleep 3600');
    expect(detectSoakInStep(mkStep('sleep 1;sleep 3600'), 60)).toContain('sleep 3600');
    expect(detectSoakInStep(mkStep('sleep 1\nsleep 3600'), 60)).toContain('sleep 3600');
    expect(detectSoakInStep(mkStep('sleep 1; sleep 2; sleep 3600'), 60)).toContain('sleep 3600');

    // exec and command wrapper prefixes
    expect(detectSoakInStep(mkStep('exec sleep 3600'), 60)).toContain('sleep 3600');
    expect(detectSoakInStep(mkStep('sleep 1; exec sleep 3600'), 60)).toContain('sleep 3600');
    expect(detectSoakInStep(mkStep('command sleep 3600'), 60)).toContain('sleep 3600');
    expect(detectSoakInStep(mkStep('nohup sleep 3600'), 60)).toContain('sleep 3600');
    expect(detectSoakInStep(mkStep('timeout -k 5 2h sleep 3600'), 60)).toContain('sleep 3600');
    expect(detectSoakInStep(mkStep('FOO=1 exec /bin/sleep 3600'), 60)).toContain('sleep 3600');

    // Negative controls: sleep inside heredoc data, quoted strings, comments, or short chains only
    expect(detectSoakInStep(mkStep([
      "cat <<'EOF' > README.md",
      "It's an example: sleep 3600",
      'EOF',
      'echo done',
    ].join('\n')), 60)).toBeNull();
    expect(detectSoakInStep(mkStep('echo "sleep 1; sleep 3600"'), 60)).toBeNull();
    expect(detectSoakInStep(mkStep('echo "exec sleep 3600"'), 60)).toBeNull();
    expect(detectSoakInStep(mkStep('echo "hello;" sleep 3600'), 60)).toBeNull();
    expect(detectSoakInStep(mkStep('# exec sleep 3600'), 60)).toBeNull();
    expect(detectSoakInStep(mkStep('sleep 1; sleep 5'), 60)).toBeNull();

    // Round-2 regressions: bash <<< here-string, executable shell heredocs, multi-line/bracket arithmetic shifts, command -v/-V, and linear-time timeout parsing
    expect(detectSoakInStep(mkStep('read -r tag <<< "release"\nsleep 3600'), 60)).toContain('sleep 3600');
    expect(detectSoakInStep(mkStep('y=$[1<<2]\nsleep 3600'), 60)).toContain('sleep 3600');
    expect(detectSoakInStep(mkStep('x=$(( a\n<< 2 ))\nsleep 3600'), 60)).toContain('sleep 3600');

    expect(detectSoakInStep(mkStep([
      "bash <<'EOF'",
      'sleep 3600',
      'EOF',
    ].join('\n')), 60)).toContain('sleep 3600');
    expect(detectSoakInStep(mkStep([
      'ssh user@host <<EOF',
      'sleep 3600',
      'EOF',
    ].join('\n')), 60)).toContain('sleep 3600');
    expect(detectSoakInStep(mkStep([
      "cat <<'EOF' | bash",
      'sleep 3600',
      'EOF',
    ].join('\n')), 60)).toContain('sleep 3600');
    expect(detectSoakInStep(mkStep([
      "bash <<'EOF'",
      "cat <<'TXT'",
      "Don't break outer quotes",
      'TXT',
      'sleep 3600',
      'EOF',
    ].join('\n')), 60)).toContain('sleep 3600');

    // command -v / -V inspects PATH without executing sleep; command -p executes it
    expect(detectSoakInStep(mkStep('command -v sleep 3600'), 60)).toBeNull();
    expect(detectSoakInStep(mkStep('command -V sleep 3600'), 60)).toBeNull();
    expect(detectSoakInStep(mkStep('command -p sleep 3600'), 60)).toContain('sleep 3600');

    // Pathological repeated timeout flags must match in linear time (no catastrophic backtracking)
    const tStart = Date.now();
    expect(detectSoakInStep(mkStep('timeout ' + '-s -s '.repeat(35) + 'x'), 60)).toBeNull();
    expect(detectSoakInStep(mkStep('timeout ' + '-s a '.repeat(35) + 'x'), 60)).toBeNull();
    expect(Date.now() - tStart).toBeLessThan(200);

    // Round-3 regressions: unquoted data heredoc $(...) expansion, variable/expression timeout durations, and let bitshift
    expect(detectSoakInStep(mkStep(['cat <<EOF', '$(sleep 3600)', 'EOF'].join('\n')), 60)).toContain('sleep 3600');
    expect(detectSoakInStep(mkStep(["cat <<'EOF'", '$(sleep 3600)', 'EOF'].join('\n')), 60)).toBeNull();
    expect(detectSoakInStep(mkStep(['cat <<EOF', "Don't run sleep 3600", 'EOF'].join('\n')), 60)).toBeNull();
    expect(detectSoakInStep(mkStep('timeout $T sleep 3600'), 60)).toContain('sleep 3600');
    expect(detectSoakInStep(mkStep('timeout ${{ inputs.t }} sleep 3600'), 60)).toContain('sleep 3600');
    expect(detectSoakInStep(mkStep('let x=1<<2\nsleep 3600'), 60)).toContain('sleep 3600');
  });

  test('buildLineMap preserves job-level needs and step lines across nested env/with/strategy blocks, and waivers suppress CI-10..CI-14', async () => {
    const wf = parseWorkflowYaml('.github/workflows/nested.yml', [
      'name: Nested',
      'on: pull_request',
      'jobs:',
      '  build:',
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 10',
      '    steps: [{ run: npm run build }]',
      '  lint:',
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 10',
      '    env:',
      '      needs: not-a-job-needs-key',
      '      LIST:',
      '        - item1',
      '    strategy:',
      '      matrix:',
      '        shard: [1, 2]',
      '    needs: [build]',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '        with:',
      '          fetch-depth: 0',
      '      - run: npx eslint .',
    ].join('\n'));
    expect(wf.jobs.lint!.needs).toEqual(['build']);
    expect(wf.jobs.lint!.needsLine).toBe(18);
    expect(wf.jobs.lint!.steps[0]!.line).toBe(20);
    expect(wf.jobs.lint!.steps[1]!.line).toBe(23);
    expect(wf.jobs.lint!.matrix?.hasExplicitShardAxis).toBe(true);

    // Waivers cleanly suppress CI-10, CI-11, CI-12, and CI-14
    const dir = makeDir('ci-audit-waive-speed-');
    writeFiles(dir, {
      '.github/workflows/pr.yml': [
        'name: PR',
        'on: pull_request',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-24.04',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '        with: { fetch-depth: 0 }',
        '      - run: npm ci && npm run build',
        '  lint:',
        '    runs-on: ubuntu-24.04',
        '    timeout-minutes: 10',
        '    needs: [build]',
        '    steps: [{ run: npx eslint . }]',
      ].join('\n'),
    });
    // First discover exact CI-10..CI-14 fingerprints, then waive them via .gstack/ci-audit.json
    let baselineOut = '';
    expect(await ciAuditMain(['static', '--root', dir, '--today', '2026-12-08', '--json'], {
      stdout: (s) => { baselineOut += s; }, stderr: () => {}, cwd: () => dir,
    })).toBe(0);
    const baseRep = JSON.parse(baselineOut) as AuditReport;
    const speedFindings = baseRep.findings.filter((f) => ['CI-10', 'CI-11', 'CI-12', 'CI-14'].includes(f.id));
    expect(speedFindings.map((f) => f.id).sort()).toEqual(['CI-10', 'CI-11', 'CI-12', 'CI-14']);
    writeFiles(dir, {
      '.gstack/ci-audit.json': JSON.stringify({
        schema_version: 1,
        waivers: speedFindings.map((f) => ({
          fingerprint: f.fingerprint,
          reason: 'approved test waiver for ' + f.id,
          expires: '2027-06-01',
          approved_by: 'ops',
        })),
      }),
    });
    let out = '';
    const code = await ciAuditMain(['static', '--root', dir, '--today', '2026-12-08', '--json'], {
      stdout: (s) => { out += s; },
      stderr: () => {},
      cwd: () => dir,
    });
    expect(code).toBe(0);
    const rep = JSON.parse(out) as AuditReport;
    expect(rep.findings.filter((f) => ['CI-10', 'CI-11', 'CI-12', 'CI-14'].includes(f.id))).toEqual([]);
    expect(rep.waived_findings.map((f) => f.id).sort()).toEqual(['CI-10', 'CI-11', 'CI-12', 'CI-14']);
  });
});

describe('published runner pricing, historical rate schedules, and account-level marginal cost accounting', () => {
  test('current published Ubicloud Standard and Premium runner rates match official published pricing', () => {
    expect(RATES_AS_OF).toBe('2026-12-14');

    const expectedUbiStandard: Array<[string, number, number]> = [
      ['ubicloud', 2, 0.00125],
      ['ubicloud-arm', 2, 0.00125],
      ['ubicloud-ubuntu-24.04', 2, 0.00125],
      ['ubicloud-arm-ubuntu-24.04', 2, 0.00125],
      ['ubicloud-standard-2', 2, 0.00125],
      ['ubicloud-standard-4', 4, 0.0025],
      ['ubicloud-standard-8', 8, 0.005],
      ['ubicloud-standard-16', 16, 0.01],
      ['ubicloud-standard-30', 30, 0.01875],
      ['ubicloud-standard-2-arm', 2, 0.00125],
      ['ubicloud-standard-4-arm', 4, 0.0025],
      ['ubicloud-standard-8-arm', 8, 0.005],
      ['ubicloud-standard-16-arm', 16, 0.01],
      ['ubicloud-standard-30-arm', 30, 0.01875],
      ['ubicloud-standard-8-ubuntu-2404', 8, 0.005],
      ['ubicloud-standard-8-ubuntu-24.04', 8, 0.005],
      ['ubicloud-standard-8-arm-ubuntu-24.04', 8, 0.005],
    ];
    for (const [label, vcpus, rate] of expectedUbiStandard) {
      const cls = classifyRunnerLabel(label);
      expect(cls.provider).toBe('ubicloud');
      expect(cls.tier).toBe('standard');
      expect(cls.vcpus).toBe(vcpus);
      expect(cls.ratePerMinUsd).toBe(rate);
      expect(cls.isFreeOnPublic).toBe(false);
      expect(cls.isPaidOnPublic).toBe(true);
      expect(cls.isPremium).toBe(false);
      expect(cls.rateEffectiveFrom).toBe('2026-09-01');
      expect(cls.rateEffectiveTo).toBeNull();
    }

    const expectedUbiPremium: Array<[string, number, number]> = [
      ['ubicloud-premium-2', 2, 0.002],
      ['ubicloud-premium-4', 4, 0.004],
      ['ubicloud-premium-8', 8, 0.008],
      ['ubicloud-premium-16', 16, 0.016],
      ['ubicloud-premium-30', 30, 0.03],
      ['ubicloud-premium-8-ubuntu-24.04', 8, 0.008],
    ];
    for (const [label, vcpus, rate] of expectedUbiPremium) {
      const cls = classifyRunnerLabel(label);
      expect(cls.provider).toBe('ubicloud');
      expect(cls.tier).toBe('premium');
      expect(cls.vcpus).toBe(vcpus);
      expect(cls.ratePerMinUsd).toBe(rate);
      expect(cls.isPremium).toBe(true);
      expect(cls.isFreeOnPublic).toBe(false);
      expect(cls.rateEffectiveFrom).toBe('2026-09-01');
      expect(cls.rateEffectiveTo).toBeNull();
    }
  });

  test('current published GitHub Actions standard and larger runner rates match official published pricing', () => {
    const expectedStandard: Array<[string, number]> = [
      ['ubuntu-slim', 0.002],
      ['ubuntu-latest', 0.006],
      ['ubuntu-24.04', 0.006],
      ['ubuntu-22.04', 0.006],
      ['ubuntu-26.04', 0.006],
      ['ubuntu-24.04-arm', 0.005],
      ['ubuntu-22.04-arm', 0.005],
      ['ubuntu-26.04-arm', 0.005],
      ['windows-latest', 0.01],
      ['windows-2022', 0.01],
      ['windows-2025', 0.01],
      ['windows-11-arm', 0.01],
      ['macos-latest', 0.062],
      ['macos-14', 0.062],
      ['macos-15', 0.062],
      ['macos-26', 0.062],
      ['macos-15-intel', 0.062],
      ['macos-26-intel', 0.062],
    ];
    for (const [label, rate] of expectedStandard) {
      const cls = classifyRunnerLabel(label);
      expect(cls.provider).toBe('github');
      expect(cls.tier).toBe('standard');
      expect(cls.ratePerMinUsd).toBe(rate);
      expect(cls.isFreeOnPublic).toBe(true);
      expect(cls.isPaidOnPublic).toBe(false);
      expect(cls.rateEffectiveFrom).toBe('2026-01-01');
      expect(cls.rateEffectiveTo).toBeNull();
    }

    const expectedLarger: Array<[string, number]> = [
      ['ubuntu-latest-4-cores', 0.012],
      ['ubuntu-latest-8-cores', 0.022],
      ['ubuntu-latest-16-cores', 0.042],
      ['ubuntu-latest-32-cores', 0.082],
      ['ubuntu-latest-64-cores', 0.162],
      ['ubuntu-latest-96-cores', 0.252],
      ['ubuntu-24.04-4-cores-arm', 0.008],
      ['ubuntu-24.04-8-cores-arm', 0.014],
      ['ubuntu-24.04-16-cores-arm', 0.026],
      ['ubuntu-24.04-32-cores-arm', 0.05],
      ['ubuntu-24.04-64-cores-arm', 0.098],
      ['windows-latest-4-cores', 0.022],
      ['windows-latest-8-cores', 0.042],
      ['windows-latest-16-cores', 0.082],
      ['windows-latest-32-cores', 0.162],
      ['windows-latest-64-cores', 0.322],
      ['windows-latest-96-cores', 0.552],
      ['windows-latest-2-cores-arm', 0.008],
      ['windows-latest-8-cores-arm', 0.026],
      ['windows-latest-64-cores-arm', 0.194],
      ['macos-latest-large', 0.077],
      ['macos-latest-xlarge', 0.102],
      ['macos-14-large', 0.077],
      ['macos-15-large', 0.077],
      ['macos-15-xlarge', 0.102],
      ['macos-26-xlarge', 0.102],
    ];
    for (const [label, rate] of expectedLarger) {
      const cls = classifyRunnerLabel(label);
      expect(cls.provider).toBe('github');
      expect(cls.tier).toBe('larger');
      expect(cls.ratePerMinUsd).toBe(rate);
      expect(cls.isFreeOnPublic).toBe(false);
      expect(cls.isPaidOnPublic).toBe(true);
      expect(cls.rateEffectiveFrom).toBe('2026-01-01');
      expect(cls.rateEffectiveTo).toBeNull();
    }

    expect(INCLUDED_ALLOWANCES_USD_PER_MONTH.github_free).toBe(12);
    expect(INCLUDED_ALLOWANCES_USD_PER_MONTH.github_pro).toBe(18);
    expect(INCLUDED_ALLOWANCES_USD_PER_MONTH.github_team).toBe(18);
    expect(INCLUDED_ALLOWANCES_USD_PER_MONTH.github_enterprise_cloud).toBe(300);
    expect(INCLUDED_ALLOWANCES_USD_PER_MONTH.ubicloud).toBe(2.5);
  });

  test('historical effective-date lookup preserves prior-period rates without retroactive overwrite', () => {
    const ubiPreMay = classifyRunnerLabel('ubicloud-standard-8', undefined, '2026-04-30');
    expect(ubiPreMay.ratePerMinUsd).toBe(0.0032);
    expect(ubiPreMay.rateEffectiveFrom).toBeNull();
    expect(ubiPreMay.rateEffectiveTo).toBe('2026-04-30');

    const ubiMay = classifyRunnerLabel('ubicloud-standard-8', undefined, '2026-05-01');
    expect(ubiMay.ratePerMinUsd).toBe(0.004);
    expect(ubiMay.rateEffectiveFrom).toBe('2026-05-01');
    expect(ubiMay.rateEffectiveTo).toBe('2026-08-31');

    const ubiAugEnd = classifyRunnerLabel('ubicloud-standard-8-arm', undefined, '2026-08-31T23:59:59Z');
    expect(ubiAugEnd.ratePerMinUsd).toBe(0.004);
    expect(ubiAugEnd.rateEffectiveFrom).toBe('2026-05-01');
    expect(ubiAugEnd.rateEffectiveTo).toBe('2026-08-31');

    const ubiSep = classifyRunnerLabel('ubicloud-standard-8', undefined, '2026-09-01');
    expect(ubiSep.ratePerMinUsd).toBe(0.005);
    expect(ubiSep.rateEffectiveFrom).toBe('2026-09-01');
    expect(ubiSep.rateEffectiveTo).toBeNull();

    expect(classifyRunnerLabel('ubicloud-premium-8', undefined, '2026-04-15').ratePerMinUsd).toBe(0.0064);
    expect(classifyRunnerLabel('ubicloud-premium-8', undefined, '2026-07-15').ratePerMinUsd).toBe(0.0064);
    expect(classifyRunnerLabel('ubicloud-premium-8', undefined, '2026-09-01').ratePerMinUsd).toBe(0.008);

    const gh2025Std = classifyRunnerLabel('ubuntu-24.04', undefined, '2025-12-31');
    expect(gh2025Std.ratePerMinUsd).toBe(0.008);
    expect(gh2025Std.rateEffectiveFrom).toBeNull();
    expect(gh2025Std.rateEffectiveTo).toBe('2025-12-31');
    expect(classifyRunnerLabel('windows-latest', undefined, '2025-12-31').ratePerMinUsd).toBe(0.016);
    expect(classifyRunnerLabel('macos-latest', undefined, '2025-12-31').ratePerMinUsd).toBe(0.08);
    expect(classifyRunnerLabel('ubuntu-latest-8-cores', undefined, '2025-12-31').ratePerMinUsd).toBe(0.032);
    expect(classifyRunnerLabel('ubuntu-22.04-64-cores', undefined, '2025-12-31').ratePerMinUsd).toBe(0.256);
    expect(classifyRunnerLabel('windows-latest-8-cores-arm', undefined, '2025-12-31').ratePerMinUsd).toBe(0.04);
    expect(classifyRunnerLabel('macos-latest-large', undefined, '2025-12-31').ratePerMinUsd).toBe(0.12);
    expect(classifyRunnerLabel('macos-latest-xlarge', undefined, '2025-12-31').ratePerMinUsd).toBe(0.16);
    expect(classifyRunnerLabel('macos-15-large', undefined, '2025-12-31').ratePerMinUsd).toBe(0.12);
    expect(classifyRunnerLabel('macos-15-xlarge', undefined, '2025-12-31').ratePerMinUsd).toBe(0.16);

    const gh2026Std = classifyRunnerLabel('ubuntu-24.04', undefined, '2026-01-01');
    expect(gh2026Std.ratePerMinUsd).toBe(0.006);
    expect(gh2026Std.rateEffectiveFrom).toBe('2026-01-01');
    expect(gh2026Std.rateEffectiveTo).toBeNull();

    const overridden = classifyRunnerLabel('ubicloud-standard-8', { 'ubicloud-standard-8': 0.0045 }, '2026-04-15');
    expect(overridden.ratePerMinUsd).toBe(0.0045);
    expect(overridden.rateEffectiveFrom).toBeNull();
    expect(overridden.rateEffectiveTo).toBeNull();

    expect(RATE_HISTORY.length).toBeGreaterThanOrEqual(3);
    expect(() => classifyRunnerLabel('ubicloud-standard-8', undefined, 'not-a-date')).toThrow(RangeError);
    expect(() => classifyRunnerLabel('ubicloud-standard-8', undefined, '2026-02-30')).toThrow(RangeError);
    expect(() => classifyRunnerLabel('ubicloud-standard-8', undefined, '2026-13-01')).toThrow(RangeError);
  });

  test('marginal billed cost separates published runner price from incremental bill and applies allowance ONCE per billing account', () => {
    const result = estimateAccountMarginalCost(
      [
        { repo: 'acme/public-oss', visibility: 'public', label: 'ubuntu-24.04', minutes: 1000, date: '2026-11-10' },
        { repo: 'acme/private-a', visibility: 'private', label: 'ubuntu-24.04', minutes: 2000, date: '2026-11-10' },
        { repo: 'acme/private-b', visibility: 'private', label: 'ubuntu-24.04', minutes: 2000, date: '2026-11-10' },
        { repo: 'acme/private-c', visibility: 'private', label: 'ubuntu-24.04', minutes: 1000, date: '2026-11-10' },
      ],
      { includedAllowanceUsdByProvider: { github: 18 } },
    );

    const [pub, privA, privB, privC] = result.items;
    expect(pub!.publishedRatePerMinUsd).toBe(0.006);
    expect(pub!.publishedListUsd).toBe(6);
    expect(pub!.allowanceConsumedUsd).toBe(0);
    expect(pub!.marginalBilledUsd).toBe(0);
    expect(pub!.billingBasis).toBe('public_free');

    expect(privA!.publishedListUsd).toBe(12);
    expect(privA!.allowanceConsumedUsd).toBe(12);
    expect(privA!.marginalBilledUsd).toBe(0);
    expect(privA!.billingBasis).toBe('within_allowance');

    expect(privB!.publishedListUsd).toBe(12);
    expect(privB!.allowanceConsumedUsd).toBe(6);
    expect(privB!.marginalBilledUsd).toBe(6);
    expect(privB!.billingBasis).toBe('partial_overage');

    expect(privC!.publishedListUsd).toBe(6);
    expect(privC!.allowanceConsumedUsd).toBe(0);
    expect(privC!.marginalBilledUsd).toBe(6);
    expect(privC!.marginalRatePerMinUsd).toBe(0.006);
    expect(privC!.billingBasis).toBe('overage');

    expect(result.totals.allowanceConsumedUsd).toBe(18);
    expect(result.totals.marginalBilledUsd).toBe(12);
    expect(result.totals.publishedListUsd).toBe(36);
    expect(result.totals.remainingAllowanceUsdByProvider.github).toBe(0);
    expect(result.byRepo['acme/private-a']!.allowanceConsumedUsd).toBe(12);
    expect(result.byRepo['acme/private-b']!.allowanceConsumedUsd).toBe(6);
    expect(result.byRepo['acme/private-c']!.allowanceConsumedUsd).toBe(0);

    const historical = estimateAccountMarginalCost(
      [
        { repo: 'acme/private-legacy', visibility: 'private', label: 'ubuntu-24.04', minutes: 1000, date: '2025-12-20' },
        { repo: 'acme/public-a', visibility: 'public', label: 'ubicloud-standard-8', minutes: 400, date: '2026-10-15' },
        { repo: 'acme/public-b', visibility: 'public', label: 'ubicloud-standard-8', minutes: 400, date: '2026-10-15' },
        { repo: 'acme/public-hist', visibility: 'public', label: 'ubicloud-standard-8', minutes: 1000, date: '2026-04-15' },
      ],
      { includedAllowanceUsdByProvider: { github: 0, ubicloud: 2.5 } },
    );
    expect(historical.items[0]!.publishedRatePerMinUsd).toBe(0.008);
    expect(historical.items[0]!.marginalBilledUsd).toBe(8);
    expect(historical.items[1]!.publishedListUsd).toBe(2);
    expect(historical.items[1]!.allowanceConsumedUsd).toBe(2);
    expect(historical.items[1]!.marginalBilledUsd).toBe(0);
    expect(historical.items[2]!.publishedListUsd).toBe(2);
    expect(historical.items[2]!.allowanceConsumedUsd).toBe(0.5);
    expect(historical.items[2]!.marginalBilledUsd).toBe(1.5);
    expect(historical.items[3]!.publishedRatePerMinUsd).toBe(0.0032);
    expect(historical.items[3]!.allowanceConsumedUsd).toBe(2.5);
    expect(historical.items[3]!.marginalBilledUsd).toBe(0.7);
    expect(historical.totals.remainingAllowanceUsdByMonth['2026-04']!.ubicloud).toBe(0);
    expect(historical.totals.remainingAllowanceUsdByMonth['2026-10']!.ubicloud).toBe(0);
    expect(historical.totals.remainingAllowanceUsdByProvider.ubicloud).toBe(0);
  });

  test('mixed dated/undated items never mint an extra allowance pool, and historical githubPlan scales monthly allowances by effective period', () => {
    // Mixing dated + undated items shares the latest dated month pool (no synthetic 'undated' double-count)
    const mixed = estimateAccountMarginalCost(
      [
        { repo: 'a', visibility: 'private', label: 'ubuntu-24.04', minutes: 2000, date: '2026-11-10' },
        { repo: 'b', visibility: 'private', label: 'ubuntu-24.04', minutes: 2000 },
      ],
      { githubPlan: 'free' },
    );
    expect(mixed.totals.allowanceConsumedUsd).toBe(12);
    expect(mixed.totals.marginalBilledUsd).toBe(12);
    expect(mixed.items[0]!.billingBasis).toBe('within_allowance');
    expect(mixed.items[1]!.billingBasis).toBe('overage');
    expect(Object.keys(mixed.totals.remainingAllowanceUsdByMonth)).toEqual(['2026-11']);
    expect(mixed.totals.remainingAllowanceUsdByProvider.github).toBe(0);

    // Partial remaining allowance from dated month carries cleanly into undated items (without hijacking remainingAllowanceUsdByProvider)
    const mixedPartial = estimateAccountMarginalCost(
      [
        { repo: 'a', visibility: 'private', label: 'ubuntu-24.04', minutes: 1000, date: '2026-11-10' },
        { repo: 'b', visibility: 'private', label: 'ubuntu-24.04', minutes: 500 },
      ],
      { githubPlan: 'free' },
    );
    expect(mixedPartial.totals.allowanceConsumedUsd).toBe(9);
    expect(mixedPartial.totals.marginalBilledUsd).toBe(0);
    expect(Object.keys(mixedPartial.totals.remainingAllowanceUsdByMonth)).toEqual(['2026-11']);
    expect(mixedPartial.totals.remainingAllowanceUsdByProvider.github).toBe(3);

    // All-undated items still share one single pool
    const allUndated = estimateAccountMarginalCost(
      [
        { repo: 'a', visibility: 'private', label: 'ubuntu-24.04', minutes: 2000 },
        { repo: 'b', visibility: 'private', label: 'ubuntu-24.04', minutes: 2000 },
      ],
      { githubPlan: 'free' },
    );
    expect(allUndated.totals.allowanceConsumedUsd).toBe(12);
    expect(allUndated.totals.marginalBilledUsd).toBe(12);
    expect(Object.keys(allUndated.totals.remainingAllowanceUsdByMonth)).toEqual(['undated']);
    expect(allUndated.totals.remainingAllowanceUsdByProvider.github).toBe(0);

    // Pre-2026 GitHub plan allowances scale to $0.008/min ($16/$24/$400) so 2,000 Free min in Dec 2025 has $0 overage
    const dec2025Free = estimateAccountMarginalCost(
      [{ repo: 'a', visibility: 'private', label: 'ubuntu-24.04', minutes: 2000, date: '2025-12-15' }],
      { githubPlan: 'free' },
    );
    expect(dec2025Free.items[0]!.publishedListUsd).toBe(16);
    expect(dec2025Free.items[0]!.allowanceConsumedUsd).toBe(16);
    expect(dec2025Free.items[0]!.marginalBilledUsd).toBe(0);
    expect(dec2025Free.items[0]!.billingBasis).toBe('within_allowance');

    const dec2025Pro = estimateAccountMarginalCost(
      [{ repo: 'a', visibility: 'private', label: 'ubuntu-24.04', minutes: 3000, date: '2025-12-15' }],
      { githubPlan: 'pro' },
    );
    expect(dec2025Pro.totals.allowanceConsumedUsd).toBe(24);
    expect(dec2025Pro.totals.marginalBilledUsd).toBe(0);

    const dec2025Ent = estimateAccountMarginalCost(
      [{ repo: 'a', visibility: 'private', label: 'ubuntu-24.04', minutes: 50000, date: '2025-12-15' }],
      { githubPlan: 'enterprise_cloud' },
    );
    expect(dec2025Ent.totals.allowanceConsumedUsd).toBe(400);
    expect(dec2025Ent.totals.marginalBilledUsd).toBe(0);

    // Cross-year call applies $16 in Dec 2025 and $12 in Jan 2026 independently
    const crossYear = estimateAccountMarginalCost(
      [
        { repo: 'a', visibility: 'private', label: 'ubuntu-24.04', minutes: 2000, date: '2025-12-15' },
        { repo: 'a', visibility: 'private', label: 'ubuntu-24.04', minutes: 2000, date: '2026-01-15' },
      ],
      { githubPlan: 'free' },
    );
    expect(crossYear.totals.publishedListUsd).toBe(28);
    expect(crossYear.totals.allowanceConsumedUsd).toBe(28);
    expect(crossYear.totals.marginalBilledUsd).toBe(0);
  });

  test('hardens prototype-chain keys, UTC/naive ISO dates, 4-digit year guard, bounded vcpus, and fail-closed validation', () => {
    const protoCustom = classifyRunnerLabel('toString', { 'ubuntu-24.04': 0.006 });
    expect(protoCustom.ratePerMinUsd).toBeNull();
    expect(protoCustom.isKnown).toBe(false);
    const protoBuiltIn = classifyRunnerLabel('constructor');
    expect(protoBuiltIn.ratePerMinUsd).toBeNull();
    expect(protoBuiltIn.isKnown).toBe(false);
    const protoDunder = classifyRunnerLabel('__proto__', { 'ubuntu-24.04': 0.006 });
    expect(protoDunder.ratePerMinUsd).toBeNull();

    expect(() => classifyRunnerLabel('ubuntu-24.04', { 'ubuntu-24.04': -0.01 })).toThrow(RangeError);
    expect(() => classifyRunnerLabel('ubuntu-24.04', { 'ubuntu-24.04': Number.NaN })).toThrow(RangeError);

    // Strict ISO-8601 + UTC/naive/2-digit offset + 4-digit year guard (1000..9999)
    expect(normalizeAsOfDate('2026-09-01 00:00:00 UTC')).toBe('2026-09-01');
    expect(normalizeAsOfDate('2026-09-01 12:34:56+00')).toBe('2026-09-01');
    expect(normalizeAsOfDate('2026-09-01T12:34:56')).toBe('2026-09-01');
    expect(normalizeAsOfDate('2026-09-01 12:34:56')).toBe('2026-09-01');
    expect(normalizeAsOfDate('2026-08-31 23:30:00-08')).toBe('2026-09-01');
    expect(normalizeAsOfDate('2026-08-31T23:30:00-08:00')).toBe('2026-09-01');
    expect(normalizeAsOfDate('2024-02-29')).toBe('2024-02-29');
    expect(normalizeAsOfDate('   ')).toBeNull();

    expect(() => normalizeAsOfDate('2026-08-31Tgarbage')).toThrow(RangeError);
    expect(() => normalizeAsOfDate('2026-08-31T99:99:99Z')).toThrow(RangeError);
    expect(() => normalizeAsOfDate('2026-04-31')).toThrow(RangeError);
    expect(() => normalizeAsOfDate('0999-12-31')).toThrow(RangeError);
    expect(() => normalizeAsOfDate('1000-01-01T00:00:00+02:00')).toThrow(RangeError);
    expect(() => normalizeAsOfDate('9999-12-31T23:00:00-02:00')).toThrow(RangeError);
    expect(safeExtractIsoDate('2026-08-31T99:99:99Z')).toBeUndefined();
    expect(safeExtractIsoDate('2026-02-29')).toBeUndefined();
    expect(safeExtractIsoDate('9999-12-31T23:00:00-02:00')).toBeUndefined();

    expect(classifyRunnerLabel('ubicloud-standard-8', undefined, '2026-08-31T23:30:00-08:00').ratePerMinUsd).toBe(0.005);
    expect(classifyRunnerLabel('ubicloud-standard-8', undefined, '2026-08-31T23:30:00Z').ratePerMinUsd).toBe(0.004);

    // Bounded vcpus (1..1024): out-of-range labels stay unknown with null vcpus/rate
    for (const bad of ['ubicloud-standard-0', 'ubicloud-standard-99999', 'ubicloud-premium-0', 'ubuntu-latest-0-cores', 'ubuntu-latest-99999-cores', 'custom-0cores', 'custom-99999cores']) {
      const cls = classifyRunnerLabel(bad);
      expect(cls.vcpus).toBeNull();
      expect(cls.ratePerMinUsd).toBeNull();
      expect(cls.isKnown).toBe(false);
    }

    // Pattern-inferred historical labels resolve against dated pattern_rates
    expect(classifyRunnerLabel('ubuntu-20.04', undefined, '2025-12-31').ratePerMinUsd).toBe(0.008);
    expect(classifyRunnerLabel('macos-13-intel', undefined, '2025-12-31').ratePerMinUsd).toBe(0.08);
    expect(classifyRunnerLabel('ubicloud', undefined, '2026-04-30').ratePerMinUsd).toBe(0.0008);
    expect(classifyRunnerLabel('ubicloud', undefined, '2026-07-01').ratePerMinUsd).toBe(0.001);
    expect(classifyRunnerLabel('ubicloud', undefined, '2026-10-01').ratePerMinUsd).toBe(0.00125);

    // Fail-closed validation of unknown githubPlan, unknown provider, negative/NaN minutes, and invalid allowances
    expect(() => estimateAccountMarginalCost([], { githubPlan: 'enterprise' as never })).toThrow(RangeError);
    expect(() => estimateAccountMarginalCost([], { includedAllowanceUsdByProvider: { aws: 10 } as never })).toThrow(RangeError);
    expect(() => estimateAccountMarginalCost([], { includedAllowanceUsdByProvider: { github: -1 } })).toThrow(RangeError);
    expect(() => estimateAccountMarginalCost([], { includedAllowanceUsdByProvider: { github: Number.NaN } })).toThrow(RangeError);
    expect(() => estimateAccountMarginalCost([{ repo: 'a', visibility: 'private', label: 'ubuntu-24.04', minutes: -5 }])).toThrow(RangeError);
    expect(() => estimateAccountMarginalCost([{ repo: 'a', visibility: 'private', label: 'ubuntu-24.04', minutes: Number.NaN }])).toThrow(RangeError);
    expect(() => estimateAccountMarginalCost([{ repo: 'a', visibility: 'private', label: 'ubuntu-24.04', minutes: Number.POSITIVE_INFINITY }])).toThrow(RangeError);
  });

  test('estimateAccountMarginalCost handles chronological ordering, larger-runner plan defaults, rounding, zero usage, and __proto__ repos', () => {
    const unordered = estimateAccountMarginalCost(
      [
        { repo: 'acme/late', visibility: 'private', label: 'ubuntu-24.04', minutes: 2000, date: '2026-11-20' },
        { repo: 'acme/early', visibility: 'private', label: 'ubuntu-24.04', minutes: 2000, date: '2026-11-05' },
      ],
      { githubPlan: 'free' },
    );
    expect(unordered.items[1]!.repo).toBe('acme/early');
    expect(unordered.items[1]!.billingBasis).toBe('within_allowance');
    expect(unordered.items[1]!.allowanceConsumedUsd).toBe(12);
    expect(unordered.items[0]!.repo).toBe('acme/late');
    expect(unordered.items[0]!.billingBasis).toBe('overage');
    expect(unordered.items[0]!.marginalBilledUsd).toBe(12);

    // allowGithubLargerOnAllowance defaults true on team / enterprise_cloud, false on free / pro, and respects explicit override
    const teamLarger = estimateAccountMarginalCost(
      [{ repo: 'acme/team', visibility: 'private', label: 'ubuntu-latest-8-cores', minutes: 500, date: '2026-11-10' }],
      { githubPlan: 'team' },
    );
    expect(teamLarger.items[0]!.publishedListUsd).toBe(11);
    expect(teamLarger.items[0]!.allowanceConsumedUsd).toBe(11);
    expect(teamLarger.items[0]!.marginalBilledUsd).toBe(0);
    expect(teamLarger.items[0]!.billingBasis).toBe('within_allowance');

    const entLarger = estimateAccountMarginalCost(
      [{ repo: 'acme/ent', visibility: 'private', label: 'macos-15-xlarge', minutes: 100, date: '2026-11-10' }],
      { githubPlan: 'enterprise_cloud' },
    );
    expect(entLarger.items[0]!.publishedListUsd).toBe(10.2);
    expect(entLarger.items[0]!.allowanceConsumedUsd).toBe(10.2);
    expect(entLarger.items[0]!.marginalBilledUsd).toBe(0);

    const teamExplicitFalse = estimateAccountMarginalCost(
      [{ repo: 'acme/team', visibility: 'private', label: 'ubuntu-latest-8-cores', minutes: 500, date: '2026-11-10' }],
      { githubPlan: 'team', allowGithubLargerOnAllowance: false },
    );
    expect(teamExplicitFalse.items[0]!.allowanceConsumedUsd).toBe(0);
    expect(teamExplicitFalse.items[0]!.marginalBilledUsd).toBe(11);

    const freeLarger = estimateAccountMarginalCost(
      [{ repo: 'acme/free', visibility: 'private', label: 'ubuntu-latest-8-cores', minutes: 500, date: '2026-11-10' }],
      { githubPlan: 'free' },
    );
    expect(freeLarger.items[0]!.allowanceConsumedUsd).toBe(0);
    expect(freeLarger.items[0]!.marginalBilledUsd).toBe(11);

    const edges = estimateAccountMarginalCost(
      [
        { repo: 'acme/a', visibility: 'private', label: 'ubuntu-latest-8-cores', minutes: 1.2, date: '2026-11-10' },
        { repo: 'acme/a', visibility: 'private', label: 'self-hosted', minutes: 5, date: '2026-11-10' },
        { repo: 'acme/a', visibility: 'private', label: 'ubuntu-24.04', minutes: 0, date: '2026-11-10' },
        { repo: '__proto__', visibility: 'private', label: 'ubuntu-24.04', minutes: 10, date: '2026-11-10' },
      ],
      { includedAllowanceUsdByProvider: { github: 0 } },
    );
    expect(edges.items[0]!.billedMinutes).toBe(2);
    expect(edges.items[0]!.billingBasis).toBe('overage');
    expect(edges.items[1]!.billingBasis).toBe('unknown');
    expect(edges.items[2]!.billingBasis).toBe('zero_usage');
    expect(edges.items[2]!.marginalBilledUsd).toBe(0);
    expect(edges.byRepo['acme/a']!.billedMinutes).toBe(7);
    expect(Object.getPrototypeOf(edges.byRepo)).toBeNull();
    expect(edges.byRepo['__proto__']!.billedMinutes).toBe(10);

    expect(edges.byRepo['acme/a']!.unpricedMinutes).toBe(5);
    expect(edges.byRepo['acme/a']!.unknownItemCount).toBe(1);
    expect(edges.totals.unpricedMinutes).toBe(5);
    expect(edges.totals.unknownItemCount).toBe(1);

    const largerAllowed = estimateAccountMarginalCost(
      [{ repo: 'acme/b', visibility: 'unknown', label: 'ubuntu-latest-8-cores', minutes: 1.2, date: '2026-11-10' }],
      { includedAllowanceUsdByProvider: { github: 18 }, allowGithubLargerOnAllowance: true, roundGithubMinutes: false },
    );
    expect(largerAllowed.items[0]!.billedMinutes).toBe(1.2);
    expect(largerAllowed.items[0]!.billingBasis).toBe('within_allowance');
    expect(largerAllowed.items[0]!.marginalBilledUsd).toBe(0);
  });

  test('aligns undated item rates with historical bucket month, exposes unpriced rollups, and enforces strict date/pattern/option edge cases', () => {
    // Undated item bucketed into historical latestDatedMonth (2025-12) prices at 2025-12 ($0.008/min), matching the $16 pool
    const mixedHistorical = estimateAccountMarginalCost(
      [
        { repo: 'a', visibility: 'private', label: 'ubuntu-24.04', minutes: 1000, date: '2025-12-15' },
        { repo: 'b', visibility: 'private', label: 'ubuntu-24.04', minutes: 1000 },
      ],
      { githubPlan: 'free' },
    );
    expect(mixedHistorical.items[0]!.publishedRatePerMinUsd).toBe(0.008);
    expect(mixedHistorical.items[1]!.publishedRatePerMinUsd).toBe(0.008);
    expect(mixedHistorical.items[1]!.publishedListUsd).toBe(8);
    expect(mixedHistorical.items[1]!.allowanceConsumedUsd).toBe(8);
    expect(mixedHistorical.items[1]!.marginalBilledUsd).toBe(0);
    expect(mixedHistorical.totals.publishedListUsd).toBe(16);
    expect(mixedHistorical.totals.allowanceConsumedUsd).toBe(16);
    expect(mixedHistorical.totals.marginalBilledUsd).toBe(0);
    expect(mixedHistorical.totals.remainingAllowanceUsdByProvider.github).toBe(0);

    // Empty usageItems returns zero totals with configured remaining allowances
    const empty = estimateAccountMarginalCost([], { githubPlan: 'free' });
    expect(empty.items).toEqual([]);
    expect(empty.byRepo).toEqual({});
    expect(empty.totals.billedMinutes).toBe(0);
    expect(empty.totals.unpricedMinutes).toBe(0);
    expect(empty.totals.unknownItemCount).toBe(0);
    expect(empty.totals.remainingAllowanceUsdByProvider.github).toBe(12);

    // Unknown visibility on standard GitHub runner fails closed to overage without consuming private-repo allowance or assuming public_free
    const unknownVis = estimateAccountMarginalCost(
      [{ repo: 'acme/maybe-private', visibility: 'unknown', label: 'ubuntu-24.04', minutes: 1000, date: '2026-11-10' }],
      { githubPlan: 'free' },
    );
    expect(unknownVis.items[0]!.billingBasis).toBe('overage');
    expect(unknownVis.items[0]!.allowanceConsumedUsd).toBe(0);
    expect(unknownVis.items[0]!.marginalBilledUsd).toBe(6);
    expect(unknownVis.totals.remainingAllowanceUsdByProvider.github).toBe(12);

    // Invalid customRates on estimateAccountMarginalCost fail closed
    expect(() => estimateAccountMarginalCost([], { customRates: { 'ubuntu-24.04': -0.01 } })).toThrow(RangeError);
    expect(() => estimateAccountMarginalCost([], { customRates: { 'ubuntu-24.04': Number.NaN } })).toThrow(RangeError);

    // Strict date/offset parsing: UTC suffix on date-only, 1-digit hour, +0000 UTC, half-hour offsets, and integer/bounds rejection
    expect(normalizeAsOfDate('2026-09-01 UTC')).toBe('2026-09-01');
    expect(normalizeAsOfDate('2026-09-01 5:30:00+0000 UTC')).toBe('2026-09-01');
    expect(normalizeAsOfDate('2026-09-01T02:00:00+05:30')).toBe('2026-08-31');
    expect(normalizeAsOfDate('2026-08-31T23:45:00-00:30')).toBe('2026-09-01');
    expect(() => normalizeAsOfDate('2026-09-01T00:00:00+24:00')).toThrow(RangeError);
    expect(() => normalizeAsOfDate('2026-09-01T00:00:00-00:60')).toThrow(RangeError);
    expect(() => normalizeAsOfDate('2026-09-01 00:00:00+05:00 UTC')).toThrow(RangeError);
    expect(resolveUtcCalendarDay(2026.5, 9, 1)).toBeNull();
    expect(resolveUtcCalendarDay(2026, 9, 1, 1.5, 0, 0)).toBeNull();

    // Ubicloud underscore-suffixed labels and out-of-bounds premium flag preservation
    const ubiUnder = classifyRunnerLabel('ubicloud-standard-8_gpu', undefined, '2026-11-10');
    expect(ubiUnder.provider).toBe('ubicloud');
    expect(ubiUnder.vcpus).toBe(8);
    expect(ubiUnder.ratePerMinUsd).toBe(0.005);
    expect(ubiUnder.isKnown).toBe(true);

    // Out-of-bounds Ubicloud and GitHub vCPU labels fail closed to unknown (never premium or genericVcpu)
    for (const lbl of [
      'ubicloud-premium-0',
      'ubicloud-premium-99999',
      'ubicloud-standard-0-premium',
      'ubuntu-premium-0-cores',
      'windows-premium-99999-cores',
      'ubicloud-standard-0-32cores',
      'ubicloud-standard-99999-16vcpus',
    ]) {
      const cls = classifyRunnerLabel(lbl);
      expect(cls.tier).toBe('unknown');
      expect(cls.isPremium).toBe(false);
      expect(cls.vcpus).toBeNull();
      expect(cls.isKnown).toBe(false);
      expect(cls.ratePerMinUsd).toBeNull();
    }
  });
});

