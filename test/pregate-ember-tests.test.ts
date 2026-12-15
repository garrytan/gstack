/**
 * Ember-style *-test.* recognition, classic-Ember runner safety, Ember workflow
 * detection, Testem TAP summary parsing, and diff-guard Ember/QUnit support.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  analyzeDiffGuard,
  isTestFileForGuard,
  parseUnifiedDiff,
  type DiffGuardInput,
} from '../lib/pregate/checks/diff-guard';
import { commandSet } from '../lib/checks';
import { detectRunner, planRuns } from '../lib/pregate/checks/lanes';
import { DEFAULT_CONFIG } from '../lib/pregate/config';
import { buildGraph, isTestFile, testsFor } from '../lib/pregate/import-graph';
import { selectLanes } from '../lib/pregate/lane-selection';
import { parseSummary } from '../lib/pregate/summary';
import type { PregateContext, TouchedFile } from '../lib/pregate/types';
import { parseWorkflow } from '../lib/pregate/workflows';
import { cleanup, commit, makeFixtureRepo, type FixtureRepo } from './helpers/pregate-fixture';

const repos: FixtureRepo[] = [];
afterEach(() => {
  while (repos.length) cleanup(repos.pop()!);
});

function makeCtx(repo: FixtureRepo, overrides: Partial<PregateContext> = {}): PregateContext {
  const mergeBase = repo.git('merge-base', 'origin/main', 'HEAD');
  return {
    repoRoot: repo.work,
    base: 'main',
    baseRef: 'origin/main',
    baseSha: mergeBase,
    mergeBase,
    head: repo.git('rev-parse', 'HEAD'),
    wtree: repo.git('write-tree'),
    touched: [],
    config: { ...DEFAULT_CONFIG },
    configKind: 'none',
    configLabel: 'no policy',
    configFile: '.gstack/pregate.json',
    policyDeclaresLanes: false,
    registry: { entries: [] },
    registryLabel: 'none',
    lanes: [],
    platform: 'linux',
    cores: 8,
    testBackend: 'local',
    policyFrom: 'base',
    remote: null,
    allowRepoCommands: true,
    timeoutMs: 30_000,
    stallTimeoutMs: 10_000,
    scratch: path.join(repo.root, 'scratch'),
    env: { ...process.env, ...repo.env },
    explain: [],
    progress: () => {},
    ...overrides,
  };
}

function dgInput(partial: {
  touched: Array<Omit<TouchedFile, 'uncommitted'> & { uncommitted?: boolean }>;
  afterFiles?: Record<string, string>;
  baseFiles?: Record<string, string>;
  diff?: string;
}): DiffGuardInput {
  return {
    touched: partial.touched.map(t => ({ uncommitted: false, ...t })),
    diffs: partial.diff ? parseUnifiedDiff(partial.diff) : new Map(),
    afterFiles: new Map(Object.entries(partial.afterFiles ?? {})),
    baseFiles: new Map(Object.entries(partial.baseFiles ?? {})),
    trailers: {},
    config: { ...DEFAULT_CONFIG.diff_guard },
  };
}

describe('Ember *-test.* recognition (import-graph)', () => {
  test('recognizes plain JS/TS *-test.* under test/ and tests/ and rejects non-tests, fixtures, dummy/app, and .gjs/.gts', () => {
    const valid = [
      'tests/integration/components/foo-test.js',
      'tests/unit/routes/app-test.ts',
      'tests/unit/a-test.jsx',
      'tests/unit/b-test.tsx',
      'test/c-test.mjs',
      'test/d-test.cjs',
      'tests/e-test.mts',
      'tests/f-test.cts',
      'packages/my-addon/tests/unit/foo-test.ts',
      'packages/my-addon/test/bar-test.js',
      'tests/dummy/tests/unit/bar-test.js',
      'tests/unit/fixtures-test.js',
      'tests/acceptance/dummy-app-test.js',
    ];
    for (const f of valid) expect(isTestFile(f)).toBe(true);

    const invalid = [
      // Outside test/ or tests/
      'app/components/speed-test.js',
      'src/ab-test.ts',
      'foo-test.js',
      'contest/a-test.js',
      'my-tests/a-test.js',
      // Non-test names or unsupported extensions
      'tests/test-helper.js',
      'tests/foo-test.json',
      'tests/foo-test.d.ts',
      'tests/-test.js',
      'tests/foo-test.mjsx',
      // Explicitly out of scope for PR 1 (zero .gjs/.gts)
      'tests/integration/components/foo-test.gjs',
      'tests/integration/components/foo-test.gts',
      'test/a-test.gjs',
      'test/a-test.gts',
      // Strict exclusions: fixtures, __fixtures__, __snapshots__, dummy/app
      'test/fixtures/foo-test.js',
      'tests/fixtures/ember/bar-test.ts',
      'tests/testdata/foo-test.js',
      'tests/golden/bar-test.ts',
      'tests/__fixtures__/foo-test.js',
      'tests/__snapshots__/foo-test.js',
      'tests/dummy/app/components/speed-test.js',
      'packages/addon/tests/dummy/app/utils/ab-test.ts',
      'fixtures/tests/foo-test.js',
    ];
    for (const f of invalid) expect(isTestFile(f)).toBe(false);
  });

  test('stays linear-time on pathological deep test/ paths (no ReDoS)', () => {
    const deep1 = 'test/'.repeat(20_000) + 'a';
    const deep2 = 'tests/'.repeat(20_000) + 'foo-test.json';
    const t0 = performance.now();
    expect(isTestFile(deep1)).toBe(false);
    expect(isTestFile(deep2)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(200);
  });

  test('maps Ember *-test.* imports, tsconfig aliases, mixed-filename dependencies, and excludes fixtures/dummy-app from graph.tests', () => {
    const repo = makeFixtureRepo({
      baseFiles: {
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            paths: { 'my-app/*': ['./app/*'] },
          },
        }) + '\n',
        'app/components/foo.js': 'export default function foo() { return 1; }\n',
        'app/utils/bar.ts': 'export const bar = 2;\n',
        'tests/test-helper.js': 'export function start() {}\n',
        'tests/integration/components/foo-test.js': "import foo from '../../../app/components/foo';\nexport const x = foo;\n",
        'tests/unit/utils/bar-test.ts': "import { bar } from 'my-app/utils/bar';\nexport const y = bar;\n",
        'tests/unit/other.test.js': "import foo from '../../app/components/foo';\nexport const z = foo;\n",
        'tests/fixtures/sample-test.js': "import foo from '../../app/components/foo';\nexport const f = foo;\n",
        'tests/dummy/app/components/speed-test.js': 'export default function speed() { return 3; }\n',
      },
    });
    repos.push(repo);

    const graph = buildGraph(repo.work);
    expect(graph.tests.has('tests/integration/components/foo-test.js')).toBe(true);
    expect(graph.tests.has('tests/unit/utils/bar-test.ts')).toBe(true);
    expect(graph.tests.has('tests/unit/other.test.js')).toBe(true);
    expect(graph.tests.has('tests/fixtures/sample-test.js')).toBe(false);
    expect(graph.tests.has('tests/dummy/app/components/speed-test.js')).toBe(false);
    expect(graph.tests.has('tests/test-helper.js')).toBe(false);

    // Mixed-filename mapping (both -test.js and .test.js selected)
    expect(testsFor(graph, 'app/components/foo.js').tests).toEqual([
      'tests/integration/components/foo-test.js',
      'tests/unit/other.test.js',
    ]);
    // Self-mapping and tsconfig path alias
    expect(testsFor(graph, 'tests/integration/components/foo-test.js').tests).toEqual([
      'tests/integration/components/foo-test.js',
    ]);
    expect(testsFor(graph, 'app/utils/bar.ts').tests).toEqual([
      'tests/unit/utils/bar-test.ts',
    ]);
    // Explicit dependencies mapping with mixed filenames
    const decl = { 'app/**': ['tests/integration/components/foo-test.js', 'tests/unit/other.test.js'] };
    const graphDecl = buildGraph(repo.work, { declarations: decl });
    expect(testsFor(graphDecl, 'app/components/foo.js', decl).tests).toEqual([
      'tests/integration/components/foo-test.js',
      'tests/unit/other.test.js',
    ]);
    // Dummy-app file is NOT treated as self-testing
    expect(testsFor(graph, 'tests/dummy/app/components/speed-test.js').tests).toEqual([]);
  });

  test('waives a deleted Ember *-test.* file as a removed test and runs remaining owning tests', () => {
    const repo = makeFixtureRepo({
      baseFiles: {
        'app/components/foo.js': 'export default 1;\n',
        'tests/integration/components/foo-test.js': "import foo from '../../../app/components/foo';\nexport const a = foo;\n",
        'tests/unit/foo-extra-test.ts': "import foo from '../../app/components/foo';\nexport const b = foo;\n",
      },
    });
    repos.push(repo);

    commit(repo, { 'tests/integration/components/foo-test.js': null }, 'remove redundant test');
    const ctx = makeCtx(repo, {
      touched: [{ status: 'D', path: 'tests/integration/components/foo-test.js', uncommitted: false }],
    });
    const sel = selectLanes(ctx);
    expect(sel.noLane).toEqual([]);
    expect(sel.removed.map(r => r.file)).toEqual(['tests/integration/components/foo-test.js']);
    expect(sel.tests).toContain('tests/unit/foo-extra-test.ts');
  });
});

describe('Classic-Ember runner safety (lanes)', () => {
  test('returns null in detectRunner and leaves files unclaimed for ember-qunit / ember-cli without vitest/jest', () => {
    for (const devDeps of [
      { 'ember-qunit': '^8.1.0' },
      { 'ember-cli': '^5.12.0' },
      { 'ember-mocha': '^0.20.0' },
      { 'ember-cli': '^5.12.0', 'ember-qunit': '^8.1.0' },
    ]) {
      const repo = makeFixtureRepo({
        pregate: null,
        baseFiles: {
          'package.json': JSON.stringify({ name: 'my-ember-app', devDependencies: devDeps }) + '\n',
          'tests/unit/foo-test.js': "import { module, test } from 'qunit';\nmodule('foo');\n",
          'tests/unit/bar-test.ts': "import { module, test } from 'qunit';\nmodule('bar');\n",
        },
      });
      repos.push(repo);

      const ctx = makeCtx(repo);
      expect(detectRunner(ctx, ['tests/unit/foo-test.js'])).toBeNull();
      expect(detectRunner(ctx, ['tests/unit/bar-test.ts'])).toBeNull();
      expect(detectRunner(ctx, ['tests/unit/foo-test.js', 'tests/unit/bar-test.ts'])).toBeNull();
      expect(detectRunner(ctx, [])).toBeNull();

      const plan = planRuns(ctx, ['tests/unit/foo-test.js', 'tests/unit/bar-test.ts']);
      expect(plan.groups).toEqual([]);
      expect(plan.unclaimed.sort()).toEqual(['tests/unit/bar-test.ts', 'tests/unit/foo-test.js']);
    }
  });

  test('does not misroute classic Ember repos that use bun.lock or nested tests/package.json', () => {
    const repo = makeFixtureRepo({
      pregate: null,
      baseFiles: {
        'package.json': JSON.stringify({
          name: 'ember-bun-pm',
          devDependencies: { 'ember-qunit': '^8.1.0' },
        }) + '\n',
        'bun.lock': '{}\n',
        'tests/package.json': JSON.stringify({ type: 'module' }) + '\n',
        'tests/unit/foo-test.js': "import { module, test } from 'qunit';\n",
        'tests/unit/bar-test.ts': "import { module, test } from 'qunit';\n",
      },
    });
    repos.push(repo);

    const ctx = makeCtx(repo);
    expect(detectRunner(ctx, ['tests/unit/foo-test.js'])).toBeNull();
    expect(detectRunner(ctx, ['tests/unit/bar-test.ts'])).toBeNull();
    expect(detectRunner(ctx, [])).toBeNull();

    const plan = planRuns(ctx, ['tests/unit/foo-test.js', 'tests/unit/bar-test.ts']);
    expect(plan.groups).toEqual([]);
    expect(plan.unclaimed.sort()).toEqual(['tests/unit/bar-test.ts', 'tests/unit/foo-test.js']);
  });

  test('still honors explicit config.runner, vitest/jest, explicit node:test, and python tests in Ember repos', () => {
    const repo = makeFixtureRepo({
      pregate: null,
      baseFiles: {
        'package.json': JSON.stringify({
          name: 'ember-mixed',
          devDependencies: { 'ember-cli': '^5.12.0', 'ember-qunit': '^8.1.0' },
        }) + '\n',
        'tests/unit/foo-test.js': "import { module, test } from 'qunit';\n",
        'test/node-script.test.js': "import test from 'node:test';\ntest('ok', () => {});\n",
        'tests/test_py.py': 'def test_ok():\n    assert True\n',
      },
    });
    repos.push(repo);

    // Explicit config.runner always wins
    const withRunner = makeCtx(repo, {
      config: { ...DEFAULT_CONFIG, runner: 'npx ember test {files}' },
    });
    expect(detectRunner(withRunner, ['tests/unit/foo-test.js'])).toBe('npx ember test {files}');
    expect(planRuns(withRunner, ['tests/unit/foo-test.js']).groups).toEqual([
      { runner: 'npx ember test {files}', cwd: '', files: ['tests/unit/foo-test.js'] },
    ]);

    // Explicit node:test and Python still route while Ember stays unclaimed
    const ctx = makeCtx(repo);
    expect(detectRunner(ctx, ['test/node-script.test.js'])).toBe('node --test {files}');
    expect(detectRunner(ctx, ['tests/test_py.py'])).toBe('python3 -m pytest {files}');
    const plan = planRuns(ctx, ['tests/unit/foo-test.js', 'test/node-script.test.js']);
    expect(plan.groups).toEqual([
      { runner: 'node --test {files}', cwd: '', files: ['test/node-script.test.js'] },
    ]);
    expect(plan.unclaimed).toEqual(['tests/unit/foo-test.js']);

    // Co-located vitest or jest still claims the repo
    fs.writeFileSync(
      path.join(repo.work, 'package.json'),
      JSON.stringify({ name: 'ember-vitest', devDependencies: { 'ember-cli': '^5.12.0', vitest: '^2.0.0' } }) + '\n',
    );
    expect(detectRunner(ctx, ['tests/unit/foo-test.js'])).toBe('npx vitest run {files}');

    fs.writeFileSync(
      path.join(repo.work, 'package.json'),
      JSON.stringify({ name: 'ember-jest', devDependencies: { 'ember-cli': '^5.12.0', jest: '^29.0.0' } }) + '\n',
    );
    expect(detectRunner(ctx, ['tests/unit/foo-test.js'])).toBe('npx jest {files}');
  });

  test('guards nested classic Ember subpackages in a monorepo without affecting sibling packages', () => {
    const repo = makeFixtureRepo({
      pregate: null,
      baseFiles: {
        'package.json': JSON.stringify({ name: 'mono', private: true, devDependencies: { vitest: '^2.0.0' } }) + '\n',
        'packages/web/package.json': JSON.stringify({
          name: '@mono/web',
          devDependencies: { 'ember-qunit': '^8.1.0' },
        }) + '\n',
        'packages/web/tests/unit/foo-test.js': "import { module, test } from 'qunit';\n",
        'packages/api/package.json': JSON.stringify({ name: '@mono/api' }) + '\n',
        'packages/api/test/api.test.ts': 'export const ok = true;\n',
      },
    });
    repos.push(repo);

    const ctx = makeCtx(repo);
    expect(detectRunner(ctx, ['packages/web/tests/unit/foo-test.js'])).toBeNull();
    expect(detectRunner(ctx, ['packages/api/test/api.test.ts'])).toBe('npx vitest run {files}');

    const plan = planRuns(ctx, ['packages/web/tests/unit/foo-test.js', 'packages/api/test/api.test.ts']);
    expect(plan.unclaimed).toEqual(['packages/web/tests/unit/foo-test.js']);
    expect(plan.groups).toEqual([
      { runner: 'npx vitest run {files}', cwd: '', files: ['packages/api/test/api.test.ts'] },
    ]);
  });

  test('non-Ember repo keeps existing node --test / bun test fallbacks', () => {
    const repo = makeFixtureRepo({
      pregate: null,
      baseFiles: {
        'package.json': JSON.stringify({ name: 'plain-js' }) + '\n',
        'test/plain.test.js': 'console.log(1);\n',
        'test/plain.test.ts': 'export const x: number = 1;\n',
      },
    });
    repos.push(repo);

    const ctx = makeCtx(repo);
    expect(detectRunner(ctx, ['test/plain.test.js'])).toBe('node --test {files}');
    expect(detectRunner(ctx, ['test/plain.test.ts'])).toBe('bun test {files}');
  });

  test('guards scripts.test ember test/exam fallback (including quoted commands) without over-matching', () => {
    const quotedRepo = makeFixtureRepo({
      pregate: null,
      baseFiles: {
        'package.json': JSON.stringify({ name: 'script-ember', scripts: { test: 'concurrently "ember test" "npm run lint"' } }) + '\n',
        'tests/unit/a-test.js': "import { test } from 'qunit';\n",
      },
    });
    repos.push(quotedRepo);
    expect(detectRunner(makeCtx(quotedRepo), ['tests/unit/a-test.js'])).toBeNull();

    const singleQuotedRepo = makeFixtureRepo({
      pregate: null,
      baseFiles: {
        'package.json': JSON.stringify({ name: 'script-exam', scripts: { test: "sh -c 'ember exam'" } }) + '\n',
        'tests/unit/a-test.js': "import { test } from 'qunit';\n",
      },
    });
    repos.push(singleQuotedRepo);
    expect(detectRunner(makeCtx(singleQuotedRepo), ['tests/unit/a-test.js'])).toBeNull();

    const nonEmberScriptRepo = makeFixtureRepo({
      pregate: null,
      baseFiles: {
        'package.json': JSON.stringify({ name: 'not-ember', scripts: { test: 'node --test && echo "ember test-helper"' } }) + '\n',
        'test/a.test.js': 'console.log(1);\n',
      },
    });
    repos.push(nonEmberScriptRepo);
    expect(detectRunner(makeCtx(nonEmberScriptRepo), ['test/a.test.js'])).toBe('node --test {files}');
  });

  test('commandSet trust hash invalidates when classic Ember guard deps change and stays stable for non-Ember repos', () => {
    const repo = makeFixtureRepo({
      pregate: null,
      baseFiles: {
        'package.json': JSON.stringify({ name: 'ember-trust', devDependencies: { 'ember-qunit': '^8.0.0' } }) + '\n',
        'tests/unit/a-test.js': "import { test } from 'qunit';\n",
      },
    });
    repos.push(repo);

    const beforeHash = commandSet(repo.work, [], { runner: null, selection: {} });
    expect(detectRunner(makeCtx(repo), ['tests/unit/a-test.js'])).toBeNull();

    fs.writeFileSync(path.join(repo.work, 'package.json'), JSON.stringify({ name: 'ember-trust', devDependencies: {} }) + '\n');
    const afterHash = commandSet(repo.work, [], { runner: null, selection: {} });
    expect(afterHash).not.toBe(beforeHash);
    expect(detectRunner(makeCtx(repo), ['tests/unit/a-test.js'])).toBe('node --test {files}');

    // Adding an unrelated non-runner dep keeps the trust hash unchanged
    fs.writeFileSync(path.join(repo.work, 'package.json'), JSON.stringify({ name: 'ember-trust', devDependencies: { lodash: '^4.17.21' } }) + '\n');
    expect(commandSet(repo.work, [], { runner: null, selection: {} })).toBe(afterHash);
  });
});

describe('Ember workflow commands & literal paths (workflows)', () => {
  const wf = (run: string, scripts: Record<string, string> = {}) =>
    parseWorkflow(
      'ci.yml',
      [
        'name: CI',
        'on: [push]',
        'jobs:',
        '  check:',
        '    runs-on: ubuntu-24.04',
        '    steps:',
        '      - run: |',
        ...run.split('\n').map(l => '          ' + l),
        '',
      ].join('\n'),
      'linux',
      scripts,
    )[0]!;

  test('recognizes ember test and ember exam without over-matching ember-qunit installs or builds', () => {
    expect(wf('npx ember test').runsTests).toBe(true);
    expect(wf('pnpm exec ember test --path dist/client').runsTests).toBe(true);
    expect(wf('yarn ember exam --split=4 --partition=1').runsTests).toBe(true);
    expect(wf('./node_modules/.bin/ember test').runsTests).toBe(true);
    expect(wf('pnpm run check:ember', { 'check:ember': 'ember test --filter=unit' }).runsTests).toBe(true);

    // Must NOT over-match installs, builds, or non-command substrings
    expect(wf('npm i -D ember-qunit').runsTests).toBe(false);
    expect(wf('pnpm add -D qunit ember-qunit ember-exam').runsTests).toBe(false);
    expect(wf('npx ember build --environment=production').runsTests).toBe(false);
    expect(wf('npx ember test-helper').runsTests).toBe(false);
    expect(wf('echo "remember test"').runsTests).toBe(false);

    // Quoted single-line YAML scalars (outline() preserves surrounding quotes)
    const wfSingle = (runLine: string) =>
      parseWorkflow(
        'ci.yml',
        ['name: CI', 'on: [push]', 'jobs:', '  win:', '    runs-on: windows-latest', '    steps:', `      - run: ${runLine}`, ''].join('\n'),
        'linux',
      )[0]!;
    expect(wfSingle('"npx ember test"').runsTests).toBe(true);
    expect(wfSingle("'ember exam'").runsTests).toBe(true);
    expect(wfSingle('"npx ember test --path tests/unit/foo-test.js"').testFiles).toEqual(['tests/unit/foo-test.js']);
    expect(wfSingle('"npx ember test-helper"').runsTests).toBe(false);
  });

  test('extracts Ember *-test.* literal paths while respecting cd, exclusions, and zero .gjs/.gts', () => {
    expect(wf('npx ember test tests/integration/components/foo-test.js').testFiles).toEqual([
      'tests/integration/components/foo-test.js',
    ]);
    expect(wf('cd tests && npx ember test unit/bar-test.ts').testFiles).toEqual([
      'tests/unit/bar-test.ts',
    ]);
    expect(wf('cd packages/app && npx ember test tests/unit/baz-test.mjs').testFiles).toEqual([
      'packages/app/tests/unit/baz-test.mjs',
    ]);
    // Exclusions and non-tests stay excluded
    expect(wf('node app/speed-test.js').testFiles).toEqual([]);
    expect(wf('npx ember test tests/fixtures/foo-test.js').testFiles).toEqual([]);
    expect(wf('npx ember test tests/dummy/app/speed-test.js').testFiles).toEqual([]);
    expect(wf('npx ember test tests/unit/foo-test.gjs').testFiles).toEqual([]);
    // Unknown directory conservatively leaves file set open
    expect(wf('cd "$SUBDIR" && npx ember test unit/bar-test.ts').testFiles).toEqual([]);
  });
});

describe('Testem TAP summary parsing (summary)', () => {
  test('reads # skip before # fail accurately in Testem TAP output', () => {
    const withFail = [
      '1..5',
      'ok 1 Chrome - foo',
      'ok 2 Chrome - bar',
      'ok 3 Chrome - baz',
      'ok 4 Chrome - skipped # SKIP',
      'not ok 5 Chrome - broken',
      '# tests 5',
      '# pass  3',
      '# skip  1',
      '# todo  0',
      '# fail  1',
    ].join('\n');
    expect(parseSummary(withFail, 'npx ember test {files}')).toEqual({
      executed: 4,
      skipped: 1,
      failed: 1,
    });

    const allSkipped = [
      '1..2',
      '# tests 2',
      '# pass  0',
      '# skip  2',
      '# todo  0',
      '# fail  0',
    ].join('\n');
    expect(parseSummary(allSkipped, 'npx ember test {files}')).toEqual({
      executed: 0,
      skipped: 2,
      failed: 0,
    });

    const passing = [
      '1..3',
      '# tests 3',
      '# pass  3',
      '# skip  0',
      '# todo  0',
      '# fail  0',
      '# ok',
    ].join('\n');
    expect(parseSummary(passing)).toEqual({ executed: 3, skipped: 0, failed: 0 });

    const noTodo = ['# tests 4', '# pass  2', '# skip  1', '# fail  1'].join('\n');
    expect(parseSummary(noTodo)).toEqual({ executed: 3, skipped: 1, failed: 1 });

    // Multi-partition ember exam output sums across blocks
    const multiPartition = [
      '# tests 3',
      '# pass  2',
      '# skip  1',
      '# fail  0',
      '# tests 2',
      '# pass  1',
      '# skip  0',
      '# fail  1',
    ].join('\n');
    expect(parseSummary(multiPartition, 'npx ember exam --split=2')).toEqual({
      executed: 4,
      skipped: 1,
      failed: 1,
    });

    // Compound runner combining another recognized runner with ember test/exam keeps Testem counts
    const compound = [
      ' Test Files  1 passed (1)',
      '      Tests  3 passed (3)',
      '1..2',
      'ok 1 Chrome - passes',
      'not ok 2 Chrome - fails',
      '# tests 2',
      '# pass  1',
      '# skip  0',
      '# fail  1',
    ].join('\n');
    expect(parseSummary(compound, 'vitest run && ember test')).toEqual({
      executed: 5,
      skipped: 0,
      failed: 1,
    });
    expect(parseSummary(compound, 'vitest run && npx ember exam --split=2')).toEqual({
      executed: 5,
      skipped: 0,
      failed: 1,
    });
  });
});

describe('diff-guard Ember testStem and QUnit skip/only support', () => {
  test('isTestFileForGuard recognizes Ember *-test.* and excludes fixtures, snapshots, dummy/app, and .gjs/.gts', () => {
    expect(isTestFileForGuard('tests/integration/components/foo-test.js')).toBe(true);
    expect(isTestFileForGuard('tests\\unit\\bar-test.ts')).toBe(true);
    expect(isTestFileForGuard('tests/fixtures/foo-test.js')).toBe(false);
    expect(isTestFileForGuard('tests/__snapshots__/foo-test.js')).toBe(false);
    expect(isTestFileForGuard('tests/dummy/app/components/speed-test.js')).toBe(false);
    expect(isTestFileForGuard('app/components/speed-test.js')).toBe(false);
    expect(isTestFileForGuard('tests/unit/foo-test.gjs')).toBe(false);
    expect(isTestFileForGuard('tests/unit/foo-test.gts')).toBe(false);
  });

  test('strips -test.* in testStem so splitting an Ember test file counts as relocated', () => {
    const oldContent = [
      "import { module, test } from 'qunit';",
      "module('Unit | foo', function () {",
      "  test('case one', function (assert) { assert.strictEqual(a(), 1); });",
      "  test('case two', function (assert) { assert.strictEqual(b(), 2); });",
      '});',
      '',
    ].join('\n');
    const split1 = [
      "import { module, test } from 'qunit';",
      "module('Unit | foo part 1', function () {",
      "  test('case one renamed', function (assert) { assert.strictEqual(a(), 1); });",
      '});',
      '',
    ].join('\n');
    const split2 = [
      "import { module, test } from 'qunit';",
      "module('Unit | foo part 2', function () {",
      "  test('case two renamed', function (assert) { assert.strictEqual(b(), 2); });",
      '});',
      '',
    ].join('\n');

    const res = analyzeDiffGuard(
      dgInput({
        touched: [
          { status: 'D', path: 'tests/unit/foo-test.js' },
          { status: 'A', path: 'tests/unit/foo-part1-test.js' },
          { status: 'A', path: 'tests/unit/foo-part2-test.js' },
        ],
        baseFiles: { 'tests/unit/foo-test.js': oldContent },
        afterFiles: {
          'tests/unit/foo-part1-test.js': split1,
          'tests/unit/foo-part2-test.js': split2,
        },
      }),
    );
    expect(res.findings).toEqual([]);

    // Deleting without relocation still fails deleted-test-file
    const deletedRes = analyzeDiffGuard(
      dgInput({
        touched: [{ status: 'D', path: 'tests/unit/foo-test.js' }],
        baseFiles: { 'tests/unit/foo-test.js': oldContent },
      }),
    );
    expect(deletedRes.findings.map(f => f.rule)).toEqual(['deleted-test-file']);
  });

  test('detects QUnit.skip, QUnit.only, module.skip, module.only, QUnit.module.skip/only, multiline forms, and imported qunit skip/only', () => {
    const cases: Array<{ name: string; content: string; rule: 'test-skip' | 'test-only' }> = [
      {
        name: 'QUnit.skip with callback',
        content: "QUnit.skip('renders', function (assert) { assert.ok(x); });\n",
        rule: 'test-skip',
      },
      {
        name: 'QUnit.skip title only',
        content: "QUnit.skip('renders');\n",
        rule: 'test-skip',
      },
      {
        name: 'QUnit.only',
        content: "QUnit.only('renders', function (assert) { assert.ok(x); });\n",
        rule: 'test-only',
      },
      {
        name: 'module.skip',
        content: "module.skip('Component | Foo', function (hooks) {});\n",
        rule: 'test-skip',
      },
      {
        name: 'module.only',
        content: "module.only('Component | Foo', function (hooks) {});\n",
        rule: 'test-only',
      },
      {
        name: 'QUnit.module.skip',
        content: "QUnit.module.skip('Component | Foo', function (hooks) {});\n",
        rule: 'test-skip',
      },
      {
        name: 'QUnit.module.only',
        content: "QUnit.module.only('Component | Foo', function (hooks) {});\n",
        rule: 'test-only',
      },
      {
        name: 'multiline QUnit.skip',
        content: "QUnit\n  .skip('renders', function (assert) { assert.ok(x); });\n",
        rule: 'test-skip',
      },
      {
        name: 'multiline QUnit.module.only',
        content: "QUnit\n  .module.only('Component | Foo', function () {});\n",
        rule: 'test-only',
      },
      {
        name: 'multiline module.skip',
        content: "module\n  .skip('Component | Foo', function () {});\n",
        rule: 'test-skip',
      },
      {
        name: 'destructured qunit skip',
        content: "import { module, skip } from 'qunit';\nskip('renders', function (assert) { assert.ok(x); });\n",
        rule: 'test-skip',
      },
      {
        name: 'aliased ember-qunit only',
        content: "import { only as focusTest } from 'ember-qunit';\nfocusTest('renders', function (assert) { assert.ok(x); });\n",
        rule: 'test-only',
      },
      {
        name: 'default plus named qunit skip',
        content: "import QUnit, { skip } from 'qunit';\nskip('renders', function (assert) { assert.ok(x); });\n",
        rule: 'test-skip',
      },
      {
        name: 'QUnit.test.skip',
        content: "QUnit.test.skip('renders', function (assert) { assert.ok(x); });\n",
        rule: 'test-skip',
      },
      {
        name: 'QUnit.test.only',
        content: "QUnit.test.only('renders', function (assert) { assert.ok(x); });\n",
        rule: 'test-only',
      },
      {
        name: 'QUnit.test.skip.each',
        content: "QUnit.test.skip.each('cases', [1], function (assert) { assert.ok(x); });\n",
        rule: 'test-skip',
      },
      {
        name: 'QUnit.test.only.each',
        content: "QUnit.test.only.each('cases', [1], function (assert) { assert.ok(x); });\n",
        rule: 'test-only',
      },
      {
        name: 'semicolon-chained qunit import',
        content: "import { module } from 'qunit'; import { skip } from 'qunit';\nskip('renders', function (assert) { assert.ok(x); });\n",
        rule: 'test-skip',
      },
      {
        name: 'default qunit alias Q.skip',
        content: "import Q from 'qunit';\nQ.skip('renders', function (assert) { assert.ok(x); });\n",
        rule: 'test-skip',
      },
      {
        name: 'default qunit alias Q.module.only',
        content: "import Q, { test } from 'qunit';\nQ.module.only('Unit', function () {});\n",
        rule: 'test-only',
      },
      {
        name: 'namespace qunit alias Q.test.skip',
        content: "import * as Q from 'qunit';\nQ.test.skip('renders', function (assert) { assert.ok(x); });\n",
        rule: 'test-skip',
      },
      {
        name: 'aliased module.skip from qunit',
        content: "import { module as m } from 'qunit';\nm.skip('Unit', function () {});\n",
        rule: 'test-skip',
      },
      {
        name: 'aliased test.only from ember-qunit',
        content: "import { test as t } from 'ember-qunit';\nt.only('renders', function (assert) { assert.ok(x); });\n",
        rule: 'test-only',
      },
      {
        name: '3-line multiline QUnit.test.skip',
        content: "QUnit\n  .test\n  .skip('renders', function (assert) { assert.ok(x); });\n",
        rule: 'test-skip',
      },
    ];

    for (const c of cases) {
      const file = 'tests/integration/components/foo-test.js';
      const res = analyzeDiffGuard(
        dgInput({
          touched: [{ status: 'A', path: file }],
          afterFiles: { [file]: c.content },
        }),
      );
      expect(res.findings.map(f => f.rule), c.name).toContain(c.rule);
    }
  });

  test('avoids false positives on normal QUnit tests and non-QUnit local helpers named skip/only', () => {
    const cleanQUnit = [
      "import { module, test } from 'qunit';",
      "module('Integration | Component | foo', function (hooks) {",
      "  test('renders label', function (assert) {",
      "    assert.dom('.label').hasText('hello');",
      '  });',
      '});',
      '',
    ].join('\n');

    const localHelpers = [
      "// import { skip, only } from 'qunit';",
      "import { type skip as SkipType } from 'qunit';",
      'const sample = `\nimport { skip, only } from "qunit";\n`;',
      'function skip(arr: number[], n: number) { return arr.slice(n); }',
      'function only(arr: number[]) { return arr[0]; }',
      "test('array helpers', () => {",
      '  expect(skip([1, 2, 3], 1)).toEqual([2, 3]);',
      '  expect(only([1, 2])).toBe(1);',
      '  expect(other.module.skip(1)).toBe(1);',
      '  expect(myQUnit.only(1)).toBe(1);',
      '  const module = { skip: (n: number) => n, only: (n: number) => n };',
      '  expect(module.skip(4)).toBe(4);',
      '  expect(module.only(4)).toBe(4);',
      '  expect(sample.length).toBeGreaterThan(0);',
      '});',
      '',
    ].join('\n');

    const res = analyzeDiffGuard(
      dgInput({
        touched: [
          { status: 'A', path: 'tests/integration/components/foo-test.js' },
          { status: 'A', path: 'test/helpers-local.test.ts' },
        ],
        afterFiles: {
          'tests/integration/components/foo-test.js': cleanQUnit,
          'test/helpers-local.test.ts': localHelpers,
        },
      }),
    );
    expect(res.findings).toEqual([]);
  });

  test('catches deletion and emptied bodies of QUnit.test files', () => {
    const qBase = "QUnit.test('checks value', function (assert) { assert.strictEqual(calc(), 42); });\n";
    const delRes = analyzeDiffGuard(
      dgInput({
        touched: [{ status: 'D', path: 'tests/unit/calc-test.js' }],
        baseFiles: { 'tests/unit/calc-test.js': qBase },
      }),
    );
    expect(delRes.findings.map(f => f.rule)).toEqual(['deleted-test-file']);

    const emptied = "QUnit.test('checks value', function (assert) {});\n";
    const diff = [
      'diff --git a/tests/unit/calc-test.js b/tests/unit/calc-test.js',
      '--- a/tests/unit/calc-test.js',
      '+++ b/tests/unit/calc-test.js',
      '@@ -1 +1 @@',
      '-' + qBase.trimEnd(),
      '+' + emptied.trimEnd(),
      '',
    ].join('\n');
    const emptyRes = analyzeDiffGuard(
      dgInput({
        touched: [{ status: 'M', path: 'tests/unit/calc-test.js' }],
        baseFiles: { 'tests/unit/calc-test.js': qBase },
        afterFiles: { 'tests/unit/calc-test.js': emptied },
        diff,
      }),
    );
    expect(emptyRes.findings.map(f => f.rule)).toContain('empty-test-body');

    // QUnit.test.each deletion is counted as a real test file deletion
    const qEach = "QUnit.test.each('matrix', [1, 2], function (assert, v) { assert.ok(v > 0); });\n";
    const eachDel = analyzeDiffGuard(
      dgInput({
        touched: [{ status: 'D', path: 'tests/unit/matrix-test.js' }],
        baseFiles: { 'tests/unit/matrix-test.js': qEach },
      }),
    );
    expect(eachDel.findings.map(f => f.rule)).toEqual(['deleted-test-file']);

    // Editing only the QUnit import to alias skip/only as test catches pre-existing untouched calls
    const baseSkipAlias = "import { module, test } from 'qunit';\ntest('a', (a) => a.ok(x));\n";
    const afterSkipAlias = "import { module, skip as test } from 'qunit';\ntest('a', (a) => a.ok(x));\n";
    const aliasDiff = [
      'diff --git a/tests/unit/alias-test.js b/tests/unit/alias-test.js',
      '--- a/tests/unit/alias-test.js',
      '+++ b/tests/unit/alias-test.js',
      '@@ -1 +1 @@',
      '-' + baseSkipAlias.split('\n')[0],
      '+' + afterSkipAlias.split('\n')[0],
      '',
    ].join('\n');
    const aliasRes = analyzeDiffGuard(
      dgInput({
        touched: [{ status: 'M', path: 'tests/unit/alias-test.js' }],
        baseFiles: { 'tests/unit/alias-test.js': baseSkipAlias },
        afterFiles: { 'tests/unit/alias-test.js': afterSkipAlias },
        diff: aliasDiff,
      }),
    );
    expect(aliasRes.findings.map(f => f.rule)).toContain('test-skip');

    // Editing only the callee line of a multiline imported skip call is caught
    const baseMulti = "import { skip, test } from 'qunit';\ntest\n('a', (a) => a.ok(x));\n";
    const afterMulti = "import { skip, test } from 'qunit';\nskip\n('a', (a) => a.ok(x));\n";
    const multiDiff = [
      'diff --git a/tests/unit/multi-test.js b/tests/unit/multi-test.js',
      '--- a/tests/unit/multi-test.js',
      '+++ b/tests/unit/multi-test.js',
      '@@ -2 +2 @@',
      '-test',
      '+skip',
      '',
    ].join('\n');
    const multiRes = analyzeDiffGuard(
      dgInput({
        touched: [{ status: 'M', path: 'tests/unit/multi-test.js' }],
        baseFiles: { 'tests/unit/multi-test.js': baseMulti },
        afterFiles: { 'tests/unit/multi-test.js': afterMulti },
        diff: multiDiff,
      }),
    );
    expect(multiRes.findings.map(f => f.rule)).toContain('test-skip');

    // Pre-existing unchanged skip import is NOT flagged on unrelated edits
    const preSkipBase = "import { skip, test } from 'qunit';\nskip('legacy', (a) => a.ok(x));\ntest('a', (a) => a.ok(x));\n";
    const preSkipAfter = "import { skip, test } from 'qunit';\nskip('legacy', (a) => a.ok(x));\ntest('a', (a) => a.ok(y));\n";
    const preSkipDiff = [
      'diff --git a/tests/unit/preskip-test.js b/tests/unit/preskip-test.js',
      '--- a/tests/unit/preskip-test.js',
      '+++ b/tests/unit/preskip-test.js',
      '@@ -3 +3 @@',
      "-test('a', (a) => a.ok(x));",
      "+test('a', (a) => a.ok(y));",
      '',
    ].join('\n');
    const preSkipRes = analyzeDiffGuard(
      dgInput({
        touched: [{ status: 'M', path: 'tests/unit/preskip-test.js' }],
        baseFiles: { 'tests/unit/preskip-test.js': preSkipBase },
        afterFiles: { 'tests/unit/preskip-test.js': preSkipAfter },
        diff: preSkipDiff,
      }),
    );
    expect(preSkipRes.findings).toEqual([]);

    // Linear-time guards against pathological blank/comment lines and unclosed import clauses
    const blankComments = ' // x\n'.repeat(40_000) + "import { a } from 'qunit';\n";
    const tBlank = performance.now();
    const blankRes = analyzeDiffGuard(
      dgInput({
        touched: [{ status: 'A', path: 'tests/unit/blank-perf-test.js' }],
        afterFiles: { 'tests/unit/blank-perf-test.js': blankComments },
      }),
    );
    expect(performance.now() - tBlank).toBeLessThan(300);
    expect(blankRes.findings).toEqual([]);

    const pathological = 'import {\n'.repeat(10_000) + "import { test } from 'qunit';\ntest('ok', (a) => a.ok(val()));\n";
    const t0 = performance.now();
    const pathRes = analyzeDiffGuard(
      dgInput({
        touched: [{ status: 'A', path: 'tests/unit/perf-test.js' }],
        afterFiles: { 'tests/unit/perf-test.js': pathological },
      }),
    );
    expect(performance.now() - t0).toBeLessThan(500);
    expect(pathRes.findings).toEqual([]);
  });
});
