/**
 * R81 wiring (docs/pregate.md#docs-only): a docs-only pull request skips the suites, every required check still
 * concludes, a broken classifier never skips anything, and a push to main always runs the full suite.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from '../lib/spawn-sync';
import { DOCS_ONLY_STEP, LAST_STEPS, watchVerdict } from '../scripts/free-tests-watch';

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
  const gated = ['typecheck'];
  test('each job that docs-scope gates skips only when docs-scope succeeded and said docs-only', () => {
    for (const name of gated) {
      expect([name, needs(free[name])]).toEqual([name, expect.arrayContaining(['reuse', 'docs-scope'])]);
      expect([name, free[name].if]).toEqual([name, expect.stringContaining(GATE)]);
      expect([name, free[name].if]).toEqual([name, expect.stringContaining('!cancelled()')]);
    }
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
    const said = free['docs-scope'].steps.find((s: any) => s.name === DOCS_ONLY_STEP);
    expect(said.if).toBe("steps.scope.outputs.docs_only == 'true'");
    const done = (name: string, conclusion: string, steps: readonly string[] = []) => ({ name, status: 'completed', conclusion, steps: steps.map(step => ({ name: step, conclusion: 'success' })) });
    const verdict = (scope: string, steps: string[], lane: string, pullRequest = true) => watchVerdict([done('docs-scope', scope, steps), done('typecheck', 'skipped'), done('docs-lane', lane, LAST_STEPS['docs-lane'])], { shards: [1], pullRequest }).state;
    expect(verdict('success', [DOCS_ONLY_STEP], 'success')).toBe('docs-only');
    expect(verdict('success', [DOCS_ONLY_STEP], 'failure')).toBe('failed');
    expect(verdict('success', [DOCS_ONLY_STEP], 'skipped')).toBe('failed');
    expect(verdict('success', [], 'success')).toBe('failed');
    expect(verdict('failure', [DOCS_ONLY_STEP], 'success')).toBe('failed');
    expect(verdict('success', [DOCS_ONLY_STEP], 'success', false)).toBe('failed');
  });
  test('a docs-only run never records or uploads a tested tree, so a push to main cannot reuse it', () => {
    const all = free['free-tests'].steps;
    const steps = all.slice(all.findIndex((s: any) => s.id === 'watch') + 1);
    for (const s of steps.filter((s: any) => !s.wait && s.name !== 'Keep the prediction')) expect([s.name ?? s.uses, s.if?.replace(" && github.event_name == 'pull_request'", '')]).toEqual([s.name ?? s.uses, "steps.watch.outputs.route == 'tested'"]);
    expect(steps.some((s: any) => String(s.run ?? '').includes('ci-tree-reuse.ts record'))).toBe(true);
  });
});

test('windows-smoke runs in full, in one job, on every pull request', () => {
  const job = smoke['windows-smoke'];
  expect([needs(job), job.if, job.permissions]).toEqual([[], undefined, undefined]);
  for (const s of job.steps) expect([s.name ?? s.uses, s.if, s['continue-on-error']]).toEqual([s.name ?? s.uses, String(s.uses ?? '').startsWith('actions/upload-artifact@') ? 'always()' : undefined, undefined]);
});

test('every job that reads docs_only uses the fail-open-to-tests gate', () => {
  for (const [file, jobs] of [['free-tests.yml', free], ['windows-smoke.yml', smoke]] as const) {
    for (const [name, job] of Object.entries(jobs)) {
      if (name === 'docs-lane' || !String(job.if ?? '').includes('docs_only')) continue;
      expect([file, name, job.if]).toEqual([file, name, expect.stringContaining(GATE)]);
    }
  }
});
