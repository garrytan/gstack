/**
 * R81 wiring (docs/pregate.md#docs-only): a docs-only pull request skips the suites, every required check still
 * concludes, a broken classifier never skips anything, and a push to main always runs the full suite.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from '../lib/spawn-sync';

const ROOT = path.resolve(import.meta.dir, '..');
const load = (f: string) => (Bun.YAML.parse(fs.readFileSync(path.join(ROOT, '.github/workflows', f), 'utf8')) as any).jobs as Record<string, any>;
const GATE = "!(needs.docs-scope.result == 'success' && needs.docs-scope.outputs.docs_only == 'true')";
const free = load('free-tests.yml');
const smoke = load('windows-smoke.yml');
const needs = (j: any) => [j.needs ?? []].flat();

describe('docs-scope', () => {
  test('runs only on pull requests, with a two-commit checkout and the shared action', () => {
    const s = free['docs-scope'];
    expect(s.if).toBe("github.event_name == 'pull_request'");
    expect(s.permissions).toBeUndefined();
    expect(s.steps[0].with['fetch-depth']).toBe(2);
    expect(s.steps.filter((st: any) => st.uses === './.github/actions/docs-scope')).toHaveLength(1);
    expect(smoke['docs-scope']).toBeUndefined();
  });
  test('the action runs the base branch classifier and treats a missing classifier or an error as not docs-only', () => {
    const a = Bun.YAML.parse(fs.readFileSync(path.join(ROOT, '.github/actions/docs-scope/action.yml'), 'utf8')) as any;
    expect(a.runs.steps[0].with.ref).toBe('${{ github.event.pull_request.base.sha }}');
    const run: string = a.runs.steps[1].run;
    expect(run).toContain('.docs-scope-base/bin/gstack-docs-only');
    expect(run).toContain('GSTACK_BUN_CONFIG=NUL');
    expect(run).toContain('--config="${GSTACK_BUN_CONFIG:-/dev/null}"');
    expect(run).toContain('--base HEAD^1 --head HEAD');
    expect(run).toContain("echo 'docs_only=false'");
    expect(run).toContain('exit 0');
  });
});

describe('free-tests', () => {
  const suites = ['free-suite', 'typecheck', 'quick-bun-default', 'macos-named-regressions'];
  test('every suite job skips only when docs-scope succeeded and said docs-only', () => {
    for (const name of suites) {
      expect([name, needs(free[name])]).toEqual([name, expect.arrayContaining(['reuse', 'docs-scope'])]);
      expect([name, free[name].if]).toEqual([name, expect.stringContaining(GATE)]);
      expect([name, free[name].if]).toEqual([name, expect.stringContaining('!cancelled()')]);
    }
    expect(free['free-suite'].if).toContain("needs.free-plan.result == 'success'");
  });
  test('docs-lane runs the link check and the registered docs tests', () => {
    const lane = free['docs-lane'];
    expect(lane.if).toBe("needs.docs-scope.result == 'success' && needs.docs-scope.outputs.docs_only == 'true'");
    const runs = lane.steps.map((s: any) => s.run ?? '').join('\n');
    expect(runs).toContain('scripts/check-doc-links.ts --base HEAD^1');
    expect(runs).toContain('$DOCS_TESTS');
  });
  test('the required free-tests aggregator always runs and passes a docs-only pull request only after docs-lane passed', () => {
    const agg = free['free-tests'];
    expect(agg.if).toBe('always()');
    expect(needs(agg)).toEqual(expect.arrayContaining(['docs-scope', 'docs-lane']));
    const route = agg.steps[0];
    expect(route.id).toBe('route');
    expect(route.run).toContain('test "$GITHUB_EVENT_NAME" = pull_request');
    expect(route.run).toContain('test "$DOCS_LANE_RESULT" = success');
    expect(route.run.indexOf('DOCS_ONLY')).toBeLessThan(route.run.indexOf('REUSE_RESULT'));
  });
  test('a docs-only run never records or uploads a tested tree, so a push to main cannot reuse it', () => {
    const steps = free['free-tests'].steps.slice(1);
    for (const s of steps) expect([s.name ?? s.uses, s.if]).toEqual([s.name ?? s.uses, "steps.route.outputs.skip != 'true'"]);
    expect(steps.some((s: any) => String(s.run ?? '').includes('ci-tree-reuse.ts record'))).toBe(true);
  });
});

test('windows-smoke always runs in one job (no duplicate docs-scope runner), classifies pull requests fail-open in-job, and skips smoke steps only when docs-scope succeeded and said docs-only', () => {
  const job = smoke['windows-smoke'];
  expect(needs(job)).toEqual([]);
  expect(job.permissions).toBeUndefined();
  expect(job.steps[0].with['fetch-depth']).toBe(2);
  const scopeSteps = job.steps.filter((st: any) => st.uses === './.github/actions/docs-scope');
  expect(scopeSteps).toHaveLength(1);
  expect(scopeSteps[0].id).toBe('docs-scope');
  expect(scopeSteps[0].if).toBe("github.event_name == 'pull_request'");
  expect(scopeSteps[0]['timeout-minutes']).toBe(5);
  expect(scopeSteps[0]['continue-on-error']).toBe(true);
  const gateIdx = job.steps.findIndex((st: any) => String(st.run ?? '').includes('DOCS_ONLY=true'));
  expect(gateIdx).toBeGreaterThan(job.steps.indexOf(scopeSteps[0]));
  expect(job.steps[gateIdx].env).toMatchObject({
    DOCS_SCOPE_OUTCOME: '${{ steps.docs-scope.outcome }}',
    DOCS_SCOPE_ONLY: '${{ steps.docs-scope.outputs.docs_only }}',
  });
  expect(job.steps[gateIdx].run).toContain('rm -rf .docs-scope-base');
  expect(job.steps[gateIdx].run.indexOf('DOCS_ONLY=true')).toBeLessThan(job.steps[gateIdx].run.indexOf('rm -rf .docs-scope-base'));
  expect(job.steps[gateIdx].run).toContain('info/exclude');
  expect(job.steps[gateIdx + 1].if).toBe("env.DOCS_ONLY == 'true'");
  for (const s of job.steps.slice(gateIdx + 2)) expect([s.name ?? s.uses, s.if]).toEqual([s.name ?? s.uses, expect.stringMatching(/(^|&& )env\.DOCS_ONLY != 'true'$/)]);
  if (Bun.which('bash')) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-smoke-gate-'));
    try {
      for (const [outcome, only, expected] of [
        ['success', 'true', 'DOCS_ONLY=true'],
        ['success', 'false', 'DOCS_ONLY=false'],
        ['failure', 'true', 'DOCS_ONLY=false'],
        ['skipped', '', 'DOCS_ONLY=false'],
      ] as const) {
        const ghEnv = path.join(tmp, `env-${outcome}-${only}`);
        fs.writeFileSync(ghEnv, '');
        const r = spawnSync('bash', ['-euo', 'pipefail', '-c', job.steps[gateIdx].run], {
          cwd: tmp,
          env: { ...process.env, GITHUB_ENV: ghEnv, DOCS_SCOPE_OUTCOME: outcome, DOCS_SCOPE_ONLY: only },
          encoding: 'utf8',
          timeout: 15_000,
        });
        expect([outcome, only, r.status, fs.readFileSync(ghEnv, 'utf8').trim()]).toEqual([outcome, only, 0, expected]);
      }
      // Exercise read-only .docs-scope-base removal and info/exclude fallback when rm fails (Windows file lock).
      const gitRepo = path.join(tmp, 'repo');
      fs.mkdirSync(gitRepo, { recursive: true });
      spawnSync('git', ['init', '-q'], { cwd: gitRepo, timeout: 15_000 });
      const baseDir = path.join(gitRepo, '.docs-scope-base');
      fs.mkdirSync(baseDir, { recursive: true });
      fs.writeFileSync(path.join(baseDir, 'ro.txt'), 'x', { mode: 0o444 });
      const ghEnvRo = path.join(tmp, 'env-ro');
      fs.writeFileSync(ghEnvRo, '');
      const rRo = spawnSync('bash', ['-euo', 'pipefail', '-c', job.steps[gateIdx].run], {
        cwd: gitRepo,
        env: { ...process.env, GITHUB_ENV: ghEnvRo, DOCS_SCOPE_OUTCOME: 'success', DOCS_SCOPE_ONLY: 'false' },
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect([rRo.status, fs.existsSync(baseDir), fs.readFileSync(ghEnvRo, 'utf8').trim()]).toEqual([0, false, 'DOCS_ONLY=false']);
      if (process.platform !== 'win32') {
        fs.mkdirSync(baseDir, { recursive: true });
        const fakeBin = path.join(tmp, 'fake-bin');
        fs.mkdirSync(fakeBin, { recursive: true });
        fs.writeFileSync(path.join(fakeBin, 'rm'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
        fs.writeFileSync(path.join(fakeBin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        const ghEnvLocked = path.join(tmp, 'env-locked');
        fs.writeFileSync(ghEnvLocked, '');
        const rLocked = spawnSync('bash', ['-euo', 'pipefail', '-c', job.steps[gateIdx].run], {
          cwd: gitRepo,
          env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}`, GITHUB_ENV: ghEnvLocked, DOCS_SCOPE_OUTCOME: 'success', DOCS_SCOPE_ONLY: 'false' },
          encoding: 'utf8',
          timeout: 15_000,
        });
        const excludeFile = path.join(gitRepo, '.git/info/exclude');
        expect([rLocked.status, fs.readFileSync(ghEnvLocked, 'utf8').trim(), fs.readFileSync(excludeFile, 'utf8').includes('/.docs-scope-base/')]).toEqual([0, 'DOCS_ONLY=false', true]);
      }
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
});

test('every job that reads docs_only uses the fail-open-to-tests gate', () => {
  for (const [file, jobs] of [['free-tests.yml', free], ['windows-smoke.yml', smoke]] as const) {
    for (const [name, job] of Object.entries(jobs)) {
      if (name === 'docs-lane' || !String(job.if ?? '').includes('docs_only')) continue;
      expect([file, name, job.if]).toEqual([file, name, expect.stringContaining(GATE)]);
    }
  }
});
