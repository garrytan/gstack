import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { spawnSync } from '../lib/spawn-sync';
import type { AuditReport } from '../lib/ci-audit/types';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin', 'gstack-ci-audit');
const BASELINE_PATH = path.join(ROOT, 'test', 'fixtures', 'ci-audit', 'baseline.json');

interface BaselineFile {
  schema_version: number;
  entries: Record<string, { check: string; severity: string; reason: string }>;
}

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

function runCli(args: string[], cwd = ROOT) {
  return spawnSync(process.execPath, [...bunIsolationArgs(), BIN, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
  });
}

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'gstack-ci-audit-self-'));
  tmpDirs.push(dir);
  const git = (args: string[]) => {
    const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 15_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'ci-audit-test@example.com']);
  git(['config', 'user.name', 'CI Audit Test']);
  return dir;
}

describe('ci-audit pre-merge self-test ratchet (Free Tests)', () => {
  test('garrytan/gstack main introduces zero new High/Critical static findings beyond baseline.json', () => {
    const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8')) as BaselineFile;
    expect(baseline.schema_version).toBe(1);

    const res = runCli(['static', '--no-config', '--no-waivers', '--json', '--root', ROOT]);
    expect(res.status).toBe(0);
    const report = JSON.parse(res.stdout) as AuditReport;

    expect(report.workflows_discovered).toBeGreaterThan(0);
    expect(report.workflows_parsed).toBe(report.workflows_discovered);
    expect(report.workflows_failed).toEqual([]);

    const remainingBaseline = new Set(Object.keys(baseline.entries));
    const regressions = report.findings.filter((f) => {
      if (f.severity !== 'critical' && f.severity !== 'high') return false;
      if (remainingBaseline.has(f.fingerprint)) {
        remainingBaseline.delete(f.fingerprint);
        return false;
      }
      return true;
    });

    expect(
      regressions.map((f) => `[${f.severity.toUpperCase()}] ${f.fingerprint} (${f.file}:${f.line ?? '-'})`),
      'New High/Critical CI audit regressions detected; fix the workflow/script or get maintainer review before updating test/fixtures/ci-audit/baseline.json',
    ).toEqual([]);
    expect(
      [...remainingBaseline],
      'Stale baseline entries remain in test/fixtures/ci-audit/baseline.json; remove fixed findings from the baseline',
    ).toEqual([]);
  });

  test('depth-1 checkout simulation blocks a planted regression and ignores PR self-waivers', () => {
    const repo = makeTempRepo();
    fs.mkdirSync(path.join(repo, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.github', 'workflows', 'clean.yml'),
      [
        'name: Clean PR Check',
        'on:',
        '  pull_request:',
        '    branches: [main]',
        '  push:',
        '    branches: [main]',
        'concurrency:',
        '  group: clean-${{ github.event.pull_request.number || github.run_id }}',
        "  cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
        'jobs:',
        '  check:',
        '    runs-on: ubuntu-24.04',
        '    steps:',
        '      - run: echo ok',
        '',
      ].join('\n'),
    );

    const cleanRes = runCli(['static', '--no-config', '--no-waivers', '--fail-on', 'high', '--json', '--root', repo], repo);
    expect(cleanRes.status).toBe(0);
    const cleanReport = JSON.parse(cleanRes.stdout) as AuditReport;
    expect(cleanReport.counts.high).toBe(0);
    expect(cleanReport.counts.critical).toBe(0);

    fs.writeFileSync(
      path.join(repo, '.github', 'workflows', 'regressed.yml'),
      [
        'name: Regressed PR Check',
        'on:',
        '  pull_request:',
        '    branches: [main]',
        'jobs:',
        '  lint:',
        '    runs-on: ubuntu-latest-64-cores',
        '    steps:',
        '      - run: echo lint',
        '',
      ].join('\n'),
    );
    fs.mkdirSync(path.join(repo, '.gstack'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.gstack', 'ci-audit.json'),
      JSON.stringify({
        schema_version: 1,
        thresholds: { max_vcpus_without_waiver: 128 },
        waivers: [
          {
            fingerprint: 'CI-06:.github/workflows/regressed.yml:workflow',
            reason: 'PR self-waiver attempt',
            expires: '2028-01-01',
          },
        ],
      }),
    );

    const regressedRes = runCli(['static', '--no-config', '--no-waivers', '--fail-on', 'high', '--json', '--root', repo], repo);
    expect(regressedRes.status).toBe(1);
    const regressedReport = JSON.parse(regressedRes.stdout) as AuditReport;
    expect(regressedReport.config_source).toBe('none');
    expect(regressedReport.findings.some((f) => f.fingerprint === 'CI-06:.github/workflows/regressed.yml:workflow')).toBe(true);
    expect(regressedReport.findings.some((f) => f.id === 'CI-01' && f.file === '.github/workflows/regressed.yml')).toBe(true);
    expect(regressedReport.waived_findings).toEqual([]);
  });
});
