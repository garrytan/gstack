import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { ciAuditMain } from '../lib/ci-audit/cli';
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
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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
      ['CI-06:.github/workflows/branchless-push.yml:workflow', 'medium'],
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
      '.github/workflows/waived.yml': 'name: Waived\non: workflow_dispatch\njobs:\n  big: { runs-on: ubicloud-standard-32, steps: [{ run: echo 1 }] }\n',
    });
    const activeWaiverRes = runCli(['diff', '--base', 'main', '--today', '2026-12-04', '--json', '--root', repo], { cwd: repo });
    expect(activeWaiverRes.status).toBe(0);
    const activeReport = JSON.parse(activeWaiverRes.stdout) as AuditReport;
    expect(activeReport.config_source).toBe('base_ref');
    expect(activeReport.waived_findings.length).toBe(1);

    // 2. Expired base waiver restores ORIGINAL high severity and fails exit 1
    writeFiles(repo, {
      '.github/workflows/expired.yml': 'name: Expired\non: workflow_dispatch\njobs:\n  big: { runs-on: ubicloud-standard-32, steps: [{ run: echo 1 }] }\n',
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

  test('run/cache exit 2 with CI_AUDIT_RUN_UNAVAILABLE; invalid config exits 2; internal throw exits 70 with mode-0600 redacted log', async () => {
    const runRes = runCli(['run']);
    expect(runRes.status).toBe(2);
    expect(runRes.stderr).toContain('CI_AUDIT_RUN_UNAVAILABLE');
    expect(runRes.stdout).toBe('');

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
    const initRes = runCli(['init-config', '--root', dir, '--today', '2026-12-04']);
    expect(initRes.status).toBe(0);
    expect(fs.existsSync(path.join(dir, '.gstack', 'ci-audit.json'))).toBe(true);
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

  test('opt-in packaging keeps Core-10 byte-identical and skill docs scoped to static/diff', () => {
    const registry = loadSkillPacks(ROOT);
    expect(registry.packs.core?.skills).not.toContain('ci-audit');
    expect(registry.packs.ops?.skills).toContain('ci-audit');
    expect(resolveSkillPacks({ packs: 'core', registry }).enabledSkills.has('ci-audit')).toBe(false);
    expect(resolveSkillPacks({ packs: 'core', includes: 'ci-audit', registry }).enabledSkills.has('ci-audit')).toBe(true);
    const tmpl = fs.readFileSync(path.join(ROOT, 'ci-audit', 'SKILL.md.tmpl'), 'utf8');
    const fmMatch = tmpl.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    expect(fmMatch).not.toBeNull();
    const fm = Bun.YAML.parse(fmMatch![1]!) as { description?: string };
    const collapsedDesc = String(fm.description ?? '').replace(/\s+/g, ' ').trim();
    expect(collapsedDesc.length).toBeLessThanOrEqual(160);
    expect(tmpl).not.toContain('--billing-csv');
  });
});
