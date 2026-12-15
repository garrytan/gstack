/**
 * Ember-style *-test.* recognition, non-Ember helper-dir BFS safety,
 * classic-Ember runner safety & trust hashing, Ember workflow detection,
 * Testem TAP summary parsing, and diff-guard Ember/QUnit support.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { commandSet } from '../lib/checks';
import {
  analyzeDiffGuard,
  isTestFileForGuard,
  parseUnifiedDiff,
  type DiffGuardInput,
} from '../lib/pregate/checks/diff-guard';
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

function singleLineDiff(file: string, oldLine: string, newLine: string, lineNum = 1): string {
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -${lineNum} +${lineNum} @@`,
    `-${oldLine}`,
    `+${newLine}`,
    '',
  ].join('\n');
}

describe('Ember *-test.* recognition & non-Ember helper-dir safety (import-graph)', () => {
  test('recognizes plain JS/TS *-test.* under test/ and tests/ and rejects non-tests, helpers, fixtures, dummy/app, and .gjs/.gts', () => {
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
      'packages/@scope/addon/tests/unit/foo-test.js',
      'tests/dummy/tests/unit/bar-test.js',
      'tests/unit/fixtures-test.js',
      'tests/acceptance/dummy-app-test.js',
      // Ember template-helper tests live under unit/helpers or integration/helpers
      'tests/integration/helpers/format-date-test.js',
      'tests/unit/helpers/currency-test.ts',
      'packages/my-addon/tests/integration/helpers/date-test.js',
      'tests/helpers-test.js',
    ];
    for (const f of valid) expect(isTestFile(f), f).toBe(true);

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
      // Strict exclusions: fixtures, __fixtures__, __mocks__, __snapshots__, dummy/app
      'test/fixtures/foo-test.js',
      'tests/fixtures/ember/bar-test.ts',
      'tests/testdata/foo-test.js',
      'tests/golden/bar-test.ts',
      'tests/__fixtures__/foo-test.js',
      'tests/__mocks__/api-test.js',
      'tests/__snapshots__/foo-test.js',
      'tests/dummy/app/components/speed-test.js',
      'packages/addon/tests/dummy/app/utils/ab-test.ts',
      'fixtures/tests/foo-test.js',
      // Non-Ember & Ember test-helper/support directories immediately under test/ or tests/
      'test/helpers/setup-auth-test.ts',
      'tests/helpers/setup-app-test.js',
      'test/helpers/nested/make-user-test.js',
      'packages/pkg/test/helpers/build-test.ts',
      'test/helper/setup-test.js',
      'test/__helpers__/make-test.ts',
      'tests/test-helpers/setup-test.js',
      'test/test-utils/make-test.ts',
      'test/test_utils/make-test.ts',
      'tests/support/auth-test.js',
    ];
    for (const f of invalid) expect(isTestFile(f), f).toBe(false);
  });

  test('non-Ember test/helpers/*-test.ts is not a test node so testsFor BFS reaches real tests without ZERO-RUN risk', () => {
    const repo = makeFixtureRepo({
      baseFiles: {
        'src/auth.ts': 'export function verify(tok: string) { return tok.length > 0; }\n',
        'test/helpers/setup-auth-test.ts': "import { verify } from '../../src/auth';\nexport function makeAuth() { return verify('ok'); }\n",
        'test/auth.test.ts': "import { makeAuth } from './helpers/setup-auth-test';\nexport const run = makeAuth;\n",
      },
    });
    repos.push(repo);

    const graph = buildGraph(repo.work);
    expect(graph.tests.has('test/helpers/setup-auth-test.ts')).toBe(false);
    expect(graph.tests.has('test/auth.test.ts')).toBe(true);
    expect(testsFor(graph, 'src/auth.ts').tests).toEqual(['test/auth.test.ts']);
    expect(testsFor(graph, 'test/helpers/setup-auth-test.ts').tests).toEqual(['test/auth.test.ts']);
  });

  test('stays linear-time on pathological deep test/ paths (no ReDoS)', () => {
    const deep1 = 'test/'.repeat(20_000) + 'a';
    const deep2 = 'tests/'.repeat(20_000) + 'foo-test.json';
    const t0 = performance.now();
    expect(isTestFile(deep1)).toBe(false);
    expect(isTestFile(deep2)).toBe(false);
    // gstack-timing-ok: ReDoS regression guard verifying linear-time matching (actual <5ms, >400x headroom)
    expect(performance.now() - t0).toBeLessThan(2000);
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
        'app/helpers/format-date.js': 'export default function formatDate(d) { return String(d); }\n',
        'tests/test-helper.js': 'export function start() {}\n',
        'tests/integration/components/foo-test.js': "import foo from '../../../app/components/foo';\nexport const x = foo;\n",
        'tests/integration/helpers/format-date-test.js': "import formatDate from '../../../app/helpers/format-date';\nexport const h = formatDate;\n",
        'tests/unit/utils/bar-test.ts': "import { bar } from 'my-app/utils/bar';\nexport const y = bar;\n",
        'tests/unit/other.test.js': "import foo from '../../app/components/foo';\nexport const z = foo;\n",
        'tests/fixtures/sample-test.js': "import foo from '../../app/components/foo';\nexport const f = foo;\n",
        'tests/dummy/app/components/speed-test.js': 'export default function speed() { return 3; }\n',
      },
    });
    repos.push(repo);

    const graph = buildGraph(repo.work);
    expect(graph.tests.has('tests/integration/components/foo-test.js')).toBe(true);
    expect(graph.tests.has('tests/integration/helpers/format-date-test.js')).toBe(true);
    expect(graph.tests.has('tests/unit/utils/bar-test.ts')).toBe(true);
    expect(graph.tests.has('tests/unit/other.test.js')).toBe(true);
    expect(graph.tests.has('tests/fixtures/sample-test.js')).toBe(false);
    expect(graph.tests.has('tests/dummy/app/components/speed-test.js')).toBe(false);
    expect(graph.tests.has('tests/test-helper.js')).toBe(false);

    expect(testsFor(graph, 'app/components/foo.js').tests).toEqual([
      'tests/integration/components/foo-test.js',
      'tests/unit/other.test.js',
    ]);
    expect(testsFor(graph, 'app/helpers/format-date.js').tests).toEqual([
      'tests/integration/helpers/format-date-test.js',
    ]);
    expect(testsFor(graph, 'tests/integration/components/foo-test.js').tests).toEqual([
      'tests/integration/components/foo-test.js',
    ]);
    expect(testsFor(graph, 'app/utils/bar.ts').tests).toEqual([
      'tests/unit/utils/bar-test.ts',
    ]);
    const decl = { 'app/**': ['tests/integration/components/foo-test.js', 'tests/unit/other.test.js'] };
    const graphDecl = buildGraph(repo.work, { declarations: decl });
    expect(testsFor(graphDecl, 'app/components/foo.js', decl).tests).toEqual([
      'tests/integration/components/foo-test.js',
      'tests/unit/other.test.js',
    ]);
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

describe('Classic-Ember runner safety & trust hashing (lanes + checks)', () => {
  test('returns null in detectRunner and leaves files unclaimed for ember-qunit / ember-cli / ember-mocha without vitest/jest', () => {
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

    const withRunner = makeCtx(repo, {
      config: { ...DEFAULT_CONFIG, runner: 'npx ember test {files}' },
    });
    expect(detectRunner(withRunner, ['tests/unit/foo-test.js'])).toBe('npx ember test {files}');
    expect(planRuns(withRunner, ['tests/unit/foo-test.js']).groups).toEqual([
      { runner: 'npx ember test {files}', cwd: '', files: ['tests/unit/foo-test.js'] },
    ]);

    const ctx = makeCtx(repo);
    expect(detectRunner(ctx, ['test/node-script.test.js'])).toBe('node --test {files}');
    expect(detectRunner(ctx, ['tests/test_py.py'])).toBe('python3 -m pytest {files}');
    const plan = planRuns(ctx, ['tests/unit/foo-test.js', 'test/node-script.test.js']);
    expect(plan.groups).toEqual([
      { runner: 'node --test {files}', cwd: '', files: ['test/node-script.test.js'] },
    ]);
    expect(plan.unclaimed).toEqual(['tests/unit/foo-test.js']);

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

  test('guards scripts.test ember test/exam fallback without matching bun test -t "ember test" or scripts/my-ember test', () => {
    for (const [name, script, expected] of [
      ['concurrently quoted', 'concurrently "ember test" "npm run lint"', null],
      ['shell -c quoted', "sh -c 'ember exam'", null],
      ['shell -c compound', "sh -c 'npx vite build --mode development && npx ember test --path dist/client'", null],
      ['echo helper', 'node --test && echo "ember test-helper"', 'node --test {files}'],
      ['bun filter arg', 'bun test -t "ember test"', 'node --test {files}'],
      ['bun filter arg with &&', 'bun test -t "a && ember test"', 'node --test {files}'],
      ['hyphenated binary', 'scripts/my-ember test', 'node --test {files}'],
    ] as const) {
      const repo = makeFixtureRepo({
        pregate: null,
        baseFiles: {
          'package.json': JSON.stringify({ name, scripts: { test: script } }) + '\n',
          'test/a.test.js': 'console.log(1);\n',
        },
      });
      repos.push(repo);
      expect(detectRunner(makeCtx(repo), ['test/a.test.js']), name).toBe(expected);
    }
  });

  test('commandSet trust hash filters falsy dep values, survives JSON null package.json, and tracks nested monorepo runner inputs', () => {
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

    // Falsy value ("") flips detectRunner from null to node --test and MUST invalidate commandSet
    fs.writeFileSync(
      path.join(repo.work, 'package.json'),
      JSON.stringify({ name: 'ember-trust', devDependencies: { 'ember-qunit': '' } }) + '\n',
    );
    const falsyHash = commandSet(repo.work, [], { runner: null, selection: {} });
    expect(falsyHash).not.toBe(beforeHash);
    expect(detectRunner(makeCtx(repo), ['tests/unit/a-test.js'])).toBe('node --test {files}');

    // Removing the dep entirely matches the falsy hash and stays stable on unrelated non-runner dep additions
    fs.writeFileSync(path.join(repo.work, 'package.json'), JSON.stringify({ name: 'ember-trust', devDependencies: {} }) + '\n');
    const removedHash = commandSet(repo.work, [], { runner: null, selection: {} });
    expect(removedHash).toBe(falsyHash);

    fs.writeFileSync(path.join(repo.work, 'package.json'), JSON.stringify({ name: 'ember-trust', devDependencies: { lodash: '^4.17.21' } }) + '\n');
    expect(commandSet(repo.work, [], { runner: null, selection: {} })).toBe(removedHash);

    // JSON null in root package.json MUST NOT throw TypeError
    fs.writeFileSync(path.join(repo.work, 'package.json'), 'null\n');
    expect(() => commandSet(repo.work, [], { runner: null, selection: {} })).not.toThrow();
    expect(detectRunner(makeCtx(repo), ['tests/unit/a-test.js'])).toBe('node --test {files}');

    // Nested monorepo package.json runner inputs stay in lockstep with isClassicEmberScope
    const mono = makeFixtureRepo({
      pregate: null,
      baseFiles: {
        'package.json': JSON.stringify({ name: 'mono', private: true, devDependencies: { vitest: '^2.0.0' } }) + '\n',
        'packages/web/package.json': JSON.stringify({ name: '@mono/web', devDependencies: { 'ember-qunit': '^8.1.0' } }) + '\n',
        'packages/web/tests/unit/foo-test.js': "import { test } from 'qunit';\n",
        'packages/null-pkg/package.json': 'null\n',
      },
    });
    repos.push(mono);

    const monoBefore = commandSet(mono.work, [], { runner: null, selection: {} });
    expect(detectRunner(makeCtx(mono), ['packages/web/tests/unit/foo-test.js'])).toBeNull();

    // Changing nested ember-qunit to falsy "" flips detectRunner to vitest -> MUST change commandSet
    fs.writeFileSync(
      path.join(mono.work, 'packages/web/package.json'),
      JSON.stringify({ name: '@mono/web', devDependencies: { 'ember-qunit': '' } }) + '\n',
    );
    const monoFalsy = commandSet(mono.work, [], { runner: null, selection: {} });
    expect(monoFalsy).not.toBe(monoBefore);
    expect(detectRunner(makeCtx(mono), ['packages/web/tests/unit/foo-test.js'])).toBe('npx vitest run {files}');

    // Adding an unrelated nested dep keeps hash stable
    fs.writeFileSync(
      path.join(mono.work, 'packages/web/package.json'),
      JSON.stringify({ name: '@mono/web', devDependencies: { lodash: '^4.17.21' } }) + '\n',
    );
    expect(commandSet(mono.work, [], { runner: null, selection: {} })).toBe(monoFalsy);

    // Adding nested scripts.test = "ember test" flips back to null -> MUST change commandSet
    fs.writeFileSync(
      path.join(mono.work, 'packages/web/package.json'),
      JSON.stringify({ name: '@mono/web', scripts: { test: 'ember test' } }) + '\n',
    );
    const monoScript = commandSet(mono.work, [], { runner: null, selection: {} });
    expect(monoScript).not.toBe(monoFalsy);
    expect(detectRunner(makeCtx(mono), ['packages/web/tests/unit/foo-test.js'])).toBeNull();

    // Changing root packageManager, adding intermediate packageManager, or adding a nested lockfile mutates commandSet
    fs.writeFileSync(
      path.join(mono.work, 'package.json'),
      JSON.stringify({ name: 'mono', packageManager: 'bun@1.4.4' }) + '\n',
    );
    const monoRootPm = commandSet(mono.work, [], { runner: null, selection: {} });
    expect(monoRootPm).not.toBe(monoScript);

    fs.writeFileSync(
      path.join(mono.work, 'packages/package.json'),
      JSON.stringify({ name: '@mono/pkgs', packageManager: 'pnpm@9.0.0' }) + '\n',
    );
    const monoInterPm = commandSet(mono.work, [], { runner: null, selection: {} });
    expect(monoInterPm).not.toBe(monoRootPm);

    fs.writeFileSync(path.join(mono.work, 'packages/web/bun.lock'), '# lock\n');
    const monoNestedLock = commandSet(mono.work, [], { runner: null, selection: {} });
    expect(monoNestedLock).not.toBe(monoInterPm);

    // Gitignored Ember build artifacts (tmp/broccoli-*/.../package.json) must NOT mutate commandSet
    commit(mono, { '.gitignore': 'tmp/\ndist/\n' });
    const beforeBuild = commandSet(mono.work, [], { runner: null, selection: {} });
    const broccoliDir = path.join(mono.work, 'tmp/broccoli-12345/out-001/addon');
    fs.mkdirSync(broccoliDir, { recursive: true });
    fs.writeFileSync(
      path.join(broccoliDir, 'package.json'),
      JSON.stringify({ name: 'addon', devDependencies: { 'ember-qunit': '^8.0.0' } }) + '\n',
    );
    expect(commandSet(mono.work, [], { runner: null, selection: {} })).toBe(beforeBuild);
  });
});

describe('Ember workflow commands & literal paths (workflows)', () => {
  const wf = (run: string, scripts: Record<string, string> = {}, workingDir?: string) =>
    parseWorkflow(
      'ci.yml',
      [
        'name: CI',
        'on: [push]',
        'jobs:',
        '  check:',
        '    runs-on: ubuntu-24.04',
        ...(workingDir ? ['    defaults:', '      run:', `        working-directory: ${workingDir}`] : []),
        '    steps:',
        '      - run: |',
        ...run.split('\n').map(l => '          ' + l),
        '',
      ].join('\n'),
      'linux',
      scripts,
    )[0]!;

  test('recognizes ember test and ember exam without over-matching installs, builds, hyphenated scripts, or filter args', () => {
    expect(wf('npx ember test').runsTests).toBe(true);
    expect(wf('pnpm exec ember test --path dist/client').runsTests).toBe(true);
    expect(wf('pnpm --filter=@scope/app exec ember test').runsTests).toBe(true);
    expect(wf('pnpm -F @scope/app ember test').runsTests).toBe(true);
    expect(wf('yarn workspace my-app ember test').runsTests).toBe(true);
    expect(wf('yarn ember exam --split=4 --partition=1').runsTests).toBe(true);
    expect(wf('./node_modules/.bin/ember test').runsTests).toBe(true);
    expect(wf('"./node_modules/.bin/ember" test').runsTests).toBe(true);
    expect(wf('node --max-old-space-size=4096 ./node_modules/.bin/ember test').runsTests).toBe(true);
    expect(wf('pnpm run check:ember', { 'check:ember': 'ember test --filter=unit' }).runsTests).toBe(true);

    // Must NOT over-match installs, builds, non-command substrings, mismatched outer quotes, or hyphenated scripts
    expect(wf('npm i -D ember-qunit').runsTests).toBe(false);
    expect(wf('pnpm add -D qunit ember-qunit ember-exam').runsTests).toBe(false);
    expect(wf('npx ember build --environment=production').runsTests).toBe(false);
    expect(wf('npx ember test-helper').runsTests).toBe(false);
    expect(wf('echo "remember test"').runsTests).toBe(false);
    expect(wf('scripts/my-ember test').runsTests).toBe(false);
    expect(wf('echo "ember test"').runsTests).toBe(false);
    expect(wf('"bun" test -t "foo; ember test"').runsTests).toBe(false);
    expect(wf('"echo" "a; ember test"').runsTests).toBe(false);
    expect(wf('node -e "ember test"').runsTests).toBe(false);

    // Quoted single-line YAML scalars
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

  test('extracts Ember *-test.* literal paths including @scope packages while rejecting leading - flags and exclusions', () => {
    expect(wf('npx ember test tests/integration/components/foo-test.js').testFiles).toEqual([
      'tests/integration/components/foo-test.js',
    ]);
    expect(wf('cd tests && npx ember test unit/bar-test.ts').testFiles).toEqual([
      'tests/unit/bar-test.ts',
    ]);
    expect(wf('cd packages/app && npx ember test tests/unit/baz-test.mjs').testFiles).toEqual([
      'packages/app/tests/unit/baz-test.mjs',
    ]);
    // Scoped package paths with @ must NOT be truncated
    expect(wf('npx ember test packages/@scope/addon/tests/unit/foo-test.js').testFiles).toEqual([
      'packages/@scope/addon/tests/unit/foo-test.js',
    ]);
    expect(wf('cd packages/@scope/addon && npx ember test tests/unit/foo-test.js').testFiles).toEqual([
      'packages/@scope/addon/tests/unit/foo-test.js',
    ]);
    expect(wf('npx ember test --file=packages/@scope/addon/tests/unit/foo-test.js').testFiles).toEqual([
      'packages/@scope/addon/tests/unit/foo-test.js',
    ]);
    // Leading - flags under working-directory: tests MUST NOT become fake test files
    expect(wf('npx ember test --my-test.js -other-test.ts', {}, 'tests').testFiles).toEqual([]);
    expect(wf('npx ember test --my-test.js unit/real-test.js', {}, 'tests').testFiles).toEqual([
      'tests/unit/real-test.js',
    ]);
    // Helper dirs excluded; Ember template-helper tests preserved
    expect(wf('npx ember test tests/helpers/setup-auth-test.js').testFiles).toEqual([]);
    expect(wf('npx ember test tests/integration/helpers/format-date-test.js').testFiles).toEqual([
      'tests/integration/helpers/format-date-test.js',
    ]);
    // Exclusions and non-tests stay excluded
    expect(wf('node app/speed-test.js').testFiles).toEqual([]);
    expect(wf('npx ember test tests/fixtures/foo-test.js').testFiles).toEqual([]);
    expect(wf('npx ember test tests/dummy/app/speed-test.js').testFiles).toEqual([]);
    expect(wf('npx ember test tests/unit/foo-test.gjs').testFiles).toEqual([]);
    // Unknown directory conservatively leaves file set open
    expect(wf('cd "$SUBDIR" && npx ember test unit/bar-test.ts').testFiles).toEqual([]);
    // Linear-time ReDoS check on long hyphenated non-matching token
    const t0 = performance.now();
    expect(wf('npx ember test ' + 'a-'.repeat(25_000) + 'end').testFiles).toEqual([]);
    // gstack-timing-ok: ReDoS regression guard verifying linear-time token scanning (actual <10ms, >200x headroom)
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});

describe('Testem TAP summary parsing (summary)', () => {
  test('reads # skip before # fail accurately in Testem TAP output and compound commands', () => {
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

describe('diff-guard Ember testStem & Bun.Transpiler QUnit guard', () => {
  test('isTestFileForGuard recognizes Ember *-test.* and excludes helpers, fixtures, snapshots, dummy/app, and .gjs/.gts', () => {
    expect(isTestFileForGuard('tests/integration/components/foo-test.js')).toBe(true);
    expect(isTestFileForGuard('tests\\unit\\bar-test.ts')).toBe(true);
    expect(isTestFileForGuard('tests/integration/helpers/format-date-test.js')).toBe(true);
    expect(isTestFileForGuard('test/helpers/setup-auth-test.ts')).toBe(false);
    expect(isTestFileForGuard('tests/helpers/setup-app-test.js')).toBe(false);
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

    const deletedRes = analyzeDiffGuard(
      dgInput({
        touched: [{ status: 'D', path: 'tests/unit/foo-test.js' }],
        baseFiles: { 'tests/unit/foo-test.js': oldContent },
      }),
    );
    expect(deletedRes.findings.map(f => f.rule)).toEqual(['deleted-test-file']);
  });

  test('detects all QUnit skip/only/todo/each forms, multiline chains, and ES2022/BOM/import*as/brace imports', () => {
    const cases: Array<{ name: string; content: string; rule: 'test-skip' | 'test-only'; file?: string }> = [
      { name: 'QUnit.skip with callback', content: "QUnit.skip('renders', function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'QUnit.skip title only', content: "QUnit.skip('renders');\n", rule: 'test-skip' },
      { name: 'QUnit.skip.each', content: "QUnit.skip.each('cases', [1], function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'QUnit.only', content: "QUnit.only('renders', function (assert) { assert.ok(x); });\n", rule: 'test-only' },
      { name: 'QUnit.only.each', content: "QUnit.only.each('cases', [1], function (assert) { assert.ok(x); });\n", rule: 'test-only' },
      { name: 'QUnit.test.skip', content: "QUnit.test.skip('renders', function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'QUnit.test.only', content: "QUnit.test.only('renders', function (assert) { assert.ok(x); });\n", rule: 'test-only' },
      { name: 'QUnit.test.skip.each', content: "QUnit.test.skip.each('cases', [1], function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'QUnit.test.only.each', content: "QUnit.test.only.each('cases', [1], function (assert) { assert.ok(x); });\n", rule: 'test-only' },
      { name: 'QUnit.test.todo with callback', content: "QUnit.test.todo('broken', function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'QUnit.test.todo title only', content: "QUnit.test.todo('broken');\n", rule: 'test-skip' },
      { name: 'QUnit.test.todo.each', content: "QUnit.test.todo.each('broken', [1], function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'QUnit.todo', content: "QUnit.todo('broken', function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'QUnit.module.skip', content: "QUnit.module.skip('Component | Foo', function (hooks) {});\n", rule: 'test-skip' },
      { name: 'QUnit.module.only', content: "QUnit.module.only('Component | Foo', function (hooks) {});\n", rule: 'test-only' },
      { name: 'QUnit.module.todo', content: "QUnit.module.todo('Component | Foo', function (hooks) {});\n", rule: 'test-skip' },
      { name: 'module.skip', content: "module.skip('Component | Foo', function (hooks) {});\n", rule: 'test-skip' },
      { name: 'module.only', content: "module.only('Component | Foo', function (hooks) {});\n", rule: 'test-only' },
      // Multiline chains (2, 3, 4 lines, comment-interleaved, .each on next line, args on next line)
      { name: 'multiline QUnit.skip', content: "QUnit\n  .skip('renders', function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'multiline QUnit.module.only', content: "QUnit\n  .module.only('Component | Foo', function () {});\n", rule: 'test-only' },
      { name: 'multiline module.skip', content: "module\n  .skip('Component | Foo', function () {});\n", rule: 'test-skip' },
      { name: '3-line QUnit.test.skip', content: "QUnit\n  .test\n  .skip('renders', function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: '3-line QUnit.test / .skip / (', content: "QUnit.test\n  .skip\n  ('renders', function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: '4-line QUnit.test.skip.each', content: "QUnit\n  .test\n  .skip\n  .each('cases', [1], function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'multiline QUnit.test.skip + .each', content: "QUnit.test.skip\n  .each('cases', [1], function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'multiline test.skip + .each', content: "test.skip\n  .each('cases', [1], function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'multiline test.only + .each', content: "test.only\n  .each('cases', [1], function (assert) { assert.ok(x); });\n", rule: 'test-only' },
      { name: 'comment-interleaved QUnit.skip', content: "QUnit\n  // temporary\n  .skip('renders', function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'multiline module.skip( args on next lines', content: "module.skip(\n  'Component | Foo',\n  function (hooks) {}\n);\n", rule: 'test-skip' },
      { name: 'multiline module.only( args on next lines', content: "module.only(\n  'Component | Foo',\n  function (hooks) {}\n);\n", rule: 'test-only' },
      // Imported qunit / ember-qunit bindings
      { name: 'destructured qunit skip', content: "import { module, skip } from 'qunit';\nskip('renders', function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'imported skip.each', content: "import { skip } from 'qunit';\nskip.each('cases', [1], function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'multiline imported skip.each', content: "import { skip } from 'qunit';\nskip\n  .each\n  ('cases', [1], function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'imported only.each', content: "import { only } from 'ember-qunit';\nonly.each('cases', [1], function (assert) { assert.ok(x); });\n", rule: 'test-only' },
      { name: 'imported todo', content: "import { todo } from 'qunit';\ntodo('wip', function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'aliased ember-qunit only', content: "import { only as focusTest } from 'ember-qunit';\nfocusTest('renders', function (assert) { assert.ok(x); });\n", rule: 'test-only' },
      { name: 'default plus named qunit skip', content: "import QUnit, { skip } from 'qunit';\nskip('renders', function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'semicolon-chained qunit import', content: "import { module } from 'qunit'; import { skip } from 'qunit';\nskip('renders', function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'default qunit alias Q.skip', content: "import Q from 'qunit';\nQ.skip('renders', function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'default qunit alias Q.skip.each', content: "import Q from 'qunit';\nQ.skip.each('cases', [1], function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'default qunit alias Q.test.todo', content: "import Q from 'qunit';\nQ.test.todo('wip', function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'default qunit alias Q.module.only', content: "import Q, { test } from 'qunit';\nQ.module.only('Unit', function () {});\n", rule: 'test-only' },
      { name: 'namespace qunit alias Q.test.skip', content: "import * as Q from 'qunit';\nQ.test.skip('renders', function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'aliased module.skip from qunit', content: "import { module as m } from 'qunit';\nm.skip('Unit', function () {});\n", rule: 'test-skip' },
      { name: 'aliased test.only from ember-qunit', content: "import { test as t } from 'ember-qunit';\nt.only('renders', function (assert) { assert.ok(x); });\n", rule: 'test-only' },
      { name: 'aliased test.todo from ember-qunit', content: "import { test as t } from 'ember-qunit';\nt.todo('renders', function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      // ES2022 / BOM / import*as / brace-preceded / Unicode / default+ns / default named type / syntax-error fallback
      { name: 'UTF-8 BOM import', content: "\uFEFFimport { skip } from 'qunit';\nskip('renders', function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'ES2022 quoted export name skip', content: 'import { "skip" as s } from "qunit";\ns("renders", function (assert) { assert.ok(x); });\n', rule: 'test-skip' },
      { name: 'ES2022 quoted export name default', content: "import { 'default' as Q } from 'qunit';\nQ.only.each('cases', [1], function (assert) { assert.ok(x); });\n", rule: 'test-only' },
      { name: 'Unicode escape in quoted specifier & module path', content: 'import { "\\u0073kip" as s } from "\\x71unit";\ns("renders", function (assert) { assert.ok(x); });\n', rule: 'test-skip' },
      { name: 'import*as Q with no spaces', content: "import*as Q from'qunit';\nQ.skip.each('cases', [1], function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'brace-preceded import', content: "function helper() {}import{skip}from'qunit';\nskip('renders', function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'default + namespace import', content: "import Q, * as Q2 from 'qunit';\nQ2.only('renders', function (assert) { assert.ok(x); });\n", rule: 'test-only' },
      { name: 'default import named type', content: "import type from 'qunit';\ntype.skip('renders', function (assert) { assert.ok(x); });\n", rule: 'test-skip', file: 'tests/unit/foo-test.ts' },
      { name: 'mixed inline type + value import', content: "import { type skip, only } from 'qunit';\nonly('renders', function (assert) { assert.ok(x); });\n", rule: 'test-only', file: 'tests/unit/foo-test.ts' },
      { name: 'syntax error later falls back to lexical scanner', content: "import { skip } from 'qunit';\nskip('renders', function (assert) { assert.ok(x); });\nconst broken = (((;\n", rule: 'test-skip' },
      // Regex literals inside template interpolation & after control-flow ) headers never hide QUnit imports
      { name: 'regex backtick inside template interpolation before qunit import', content: "const hasBt = `${/`/.test(input)}`;\nimport { skip } from 'qunit';\nskip('renders', function (assert) { assert.ok(hasBt); });\n", rule: 'test-skip' },
      { name: 'regex quote inside template interpolation before qunit import', content: 'const hasQ = `${/"/.test(input)}`;\nimport { only } from "qunit";\nonly("renders", function (assert) { assert.ok(hasQ); });\n', rule: 'test-only' },
      { name: 'regex brace after if () control header before qunit import', content: "if (ready) /{/.test(input);\nimport { skip } from 'qunit';\nskip('renders', function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
      { name: 'regex brace after for () control header before qunit import', content: "for (; cond;) /{/.test(input);\nimport { only } from 'ember-qunit';\nonly('renders', function (assert) { assert.ok(x); });\n", rule: 'test-only' },
      { name: 'trailing-dot QUnit.skip across lines is still caught', content: "QUnit.\n  skip('renders', function (assert) { assert.ok(x); });\n", rule: 'test-skip' },
    ];

    for (const c of cases) {
      const file = c.file ?? 'tests/integration/components/foo-test.js';
      const res = analyzeDiffGuard(
        dgInput({
          touched: [{ status: 'A', path: file }],
          afterFiles: { [file]: c.content },
        }),
      );
      expect(res.findings.map(f => f.rule), c.name).toContain(c.rule);
    }
  });

  test('avoids false positives on normal QUnit tests, re-exports, template-literal fake imports beside real qunit imports, and local skip/only helpers', () => {
    const cleanQUnit = [
      "import { module, test } from 'qunit';",
      'const fakeDoc = `',
      'import { skip, only } from "qunit";',
      '`;',
      "module('Integration | Component | foo', function (hooks) {",
      "  test('renders label', function (assert) {",
      "    assert.dom('.label').hasText(fakeDoc);",
      '  });',
      '});',
      '',
    ].join('\n');

    const localHelpers = [
      "// import { skip, only } from 'qunit';",
      "import type { skip, only } from 'qunit';",
      "import { type skip as SkipType } from 'qunit';",
      "export { skip } from 'qunit';",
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
      '  expect(query.',
      '    skip(5)).toBe(5);',
      '  expect(obj.',
      '    test.skip(5)).toBe(5);',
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

    // Trailing-dot receiver call (query.\n  skip(5)) in a QUnit file importing skip must NOT false-positive
    const trailingDotQUnit = [
      "import { module, test, skip } from 'qunit';",
      "module('Unit | Query', function () {",
      "  test('paginates', function (assert) {",
      '    const r = query.',
      '      skip(5);',
      '    assert.ok(r);',
      '  });',
      '});',
      '',
    ].join('\n');
    expect(
      analyzeDiffGuard(
        dgInput({
          touched: [{ status: 'A', path: 'tests/unit/query-test.js' }],
          afterFiles: { 'tests/unit/query-test.js': trailingDotQUnit },
        }),
      ).findings,
    ).toEqual([]);
  });

  test('catches deletion, emptying, and relocation of QUnit.test and aliased Q.test / t bindings', () => {
    const qBase = "QUnit.test('checks value', function (assert) { assert.strictEqual(calc(), 42); });\n";
    expect(
      analyzeDiffGuard(dgInput({ touched: [{ status: 'D', path: 'tests/unit/calc-test.js' }], baseFiles: { 'tests/unit/calc-test.js': qBase } })).findings.map(f => f.rule),
    ).toEqual(['deleted-test-file']);

    const emptied = "QUnit.test('checks value', function (assert) {});\n";
    expect(
      analyzeDiffGuard(
        dgInput({
          touched: [{ status: 'M', path: 'tests/unit/calc-test.js' }],
          baseFiles: { 'tests/unit/calc-test.js': qBase },
          afterFiles: { 'tests/unit/calc-test.js': emptied },
          diff: singleLineDiff('tests/unit/calc-test.js', qBase.trimEnd(), emptied.trimEnd()),
        }),
      ).findings.map(f => f.rule),
    ).toContain('empty-test-body');

    const qEach = "QUnit.test.each('matrix', [1, 2], function (assert, v) { assert.ok(v > 0); });\n";
    expect(
      analyzeDiffGuard(dgInput({ touched: [{ status: 'D', path: 'tests/unit/matrix-test.js' }], baseFiles: { 'tests/unit/matrix-test.js': qEach } })).findings.map(f => f.rule),
    ).toEqual(['deleted-test-file']);

    // Aliased Q.test deletion & emptying
    const aliasQBase = "import Q from 'qunit';\nQ.test('checks alias', function (assert) { assert.strictEqual(calc(), 42); });\n";
    expect(
      analyzeDiffGuard(dgInput({ touched: [{ status: 'D', path: 'tests/unit/q-alias-test.js' }], baseFiles: { 'tests/unit/q-alias-test.js': aliasQBase } })).findings.map(f => f.rule),
    ).toEqual(['deleted-test-file']);

    const aliasQEmpty = "import Q from 'qunit';\nQ.test('checks alias', function (assert) {});\n";
    expect(
      analyzeDiffGuard(
        dgInput({
          touched: [{ status: 'M', path: 'tests/unit/q-alias-test.js' }],
          baseFiles: { 'tests/unit/q-alias-test.js': aliasQBase },
          afterFiles: { 'tests/unit/q-alias-test.js': aliasQEmpty },
          diff: singleLineDiff('tests/unit/q-alias-test.js', aliasQBase.split('\n')[1]!, aliasQEmpty.split('\n')[1]!, 2),
        }),
      ).findings.map(f => f.rule),
    ).toContain('empty-test-body');

    // Aliased test as t deletion, emptying, and relocation by test name
    const aliasTBase = "import { test as t } from 'ember-qunit';\nt('checks relocated', function (assert) { assert.strictEqual(calc(), 42); });\n";
    expect(
      analyzeDiffGuard(dgInput({ touched: [{ status: 'D', path: 'tests/unit/t-alias-test.js' }], baseFiles: { 'tests/unit/t-alias-test.js': aliasTBase } })).findings.map(f => f.rule),
    ).toEqual(['deleted-test-file']);

    const aliasTEmpty = "import { test as t } from 'ember-qunit';\nt('checks relocated', function (assert) {});\n";
    expect(
      analyzeDiffGuard(
        dgInput({
          touched: [{ status: 'M', path: 'tests/unit/t-alias-test.js' }],
          baseFiles: { 'tests/unit/t-alias-test.js': aliasTBase },
          afterFiles: { 'tests/unit/t-alias-test.js': aliasTEmpty },
          diff: singleLineDiff('tests/unit/t-alias-test.js', aliasTBase.split('\n')[1]!, aliasTEmpty.split('\n')[1]!, 2),
        }),
      ).findings.map(f => f.rule),
    ).toContain('empty-test-body');

    // Relocating aliased test by test name succeeds cleanly
    const relocatedDest = "import { test as t } from 'ember-qunit';\nt('checks relocated', function (assert) { assert.strictEqual(calc(), 42); });\n";
    expect(
      analyzeDiffGuard(
        dgInput({
          touched: [
            { status: 'D', path: 'tests/unit/t-alias-test.js' },
            { status: 'A', path: 'tests/unit/moved-somewhere-else-test.js' },
          ],
          baseFiles: { 'tests/unit/t-alias-test.js': aliasTBase },
          afterFiles: { 'tests/unit/moved-somewhere-else-test.js': relocatedDest },
        }),
      ).findings,
    ).toEqual([]);
  });

  test('catches alias rebinding ({ skip } -> { only as skip }), deletion-only uncommented imports, and stays linear-time', () => {
    // { test } -> { skip as test } catches untouched test() call
    const baseSkipAlias = "import { module, test } from 'qunit';\ntest('a', (a) => a.ok(x));\n";
    const afterSkipAlias = "import { module, skip as test } from 'qunit';\ntest('a', (a) => a.ok(x));\n";
    expect(
      analyzeDiffGuard(
        dgInput({
          touched: [{ status: 'M', path: 'tests/unit/alias-test.js' }],
          baseFiles: { 'tests/unit/alias-test.js': baseSkipAlias },
          afterFiles: { 'tests/unit/alias-test.js': afterSkipAlias },
          diff: singleLineDiff('tests/unit/alias-test.js', baseSkipAlias.split('\n')[0]!, afterSkipAlias.split('\n')[0]!),
        }),
      ).findings.map(f => f.rule),
    ).toContain('test-skip');

    // { skip } -> { only as skip } MUST flag test-only (not silently swallowed by base test-skip)
    const baseRebind = "import { skip } from 'qunit';\nskip('legacy', (a) => a.ok(x));\n";
    const afterRebind = "import { only as skip } from 'qunit';\nskip('legacy', (a) => a.ok(x));\n";
    expect(
      analyzeDiffGuard(
        dgInput({
          touched: [{ status: 'M', path: 'tests/unit/rebind-test.js' }],
          baseFiles: { 'tests/unit/rebind-test.js': baseRebind },
          afterFiles: { 'tests/unit/rebind-test.js': afterRebind },
          diff: singleLineDiff('tests/unit/rebind-test.js', baseRebind.split('\n')[0]!, afterRebind.split('\n')[0]!),
        }),
      ).findings.map(f => f.rule),
    ).toContain('test-only');

    // Deletion-only diff removing /* and */ around import { skip } from 'qunit' (0 added lines!)
    const baseCommented = "/*\nimport { skip } from 'qunit';\n*/\nskip('a', (a) => a.ok(x));\n";
    const afterUncommented = "import { skip } from 'qunit';\nskip('a', (a) => a.ok(x));\n";
    const deleteOnlyDiff = [
      'diff --git a/tests/unit/del-only-test.js b/tests/unit/del-only-test.js',
      '--- a/tests/unit/del-only-test.js',
      '+++ b/tests/unit/del-only-test.js',
      '@@ -1,1 +0,0 @@',
      '-/*',
      '@@ -3,1 +1,0 @@',
      '-*/',
      '',
    ].join('\n');
    expect(
      analyzeDiffGuard(
        dgInput({
          touched: [{ status: 'M', path: 'tests/unit/del-only-test.js' }],
          baseFiles: { 'tests/unit/del-only-test.js': baseCommented },
          afterFiles: { 'tests/unit/del-only-test.js': afterUncommented },
          diff: deleteOnlyDiff,
        }),
      ).findings.map(f => f.rule),
    ).toContain('test-skip');

    // Editing only the callee line of a multiline imported skip call is caught
    const baseMulti = "import { skip, test } from 'qunit';\ntest\n('a', (a) => a.ok(x));\n";
    const afterMulti = "import { skip, test } from 'qunit';\nskip\n('a', (a) => a.ok(x));\n";
    expect(
      analyzeDiffGuard(
        dgInput({
          touched: [{ status: 'M', path: 'tests/unit/multi-test.js' }],
          baseFiles: { 'tests/unit/multi-test.js': baseMulti },
          afterFiles: { 'tests/unit/multi-test.js': afterMulti },
          diff: singleLineDiff('tests/unit/multi-test.js', 'test', 'skip', 2),
        }),
      ).findings.map(f => f.rule),
    ).toContain('test-skip');

    // Pre-existing unchanged skip import is NOT flagged on unrelated edits
    const preSkipBase = "import { skip, test } from 'qunit';\nskip('legacy', (a) => a.ok(x));\ntest('a', (a) => a.ok(x));\n";
    const preSkipAfter = "import { skip, test } from 'qunit';\nskip('legacy', (a) => a.ok(x));\ntest('a', (a) => a.ok(y));\n";
    expect(
      analyzeDiffGuard(
        dgInput({
          touched: [{ status: 'M', path: 'tests/unit/preskip-test.js' }],
          baseFiles: { 'tests/unit/preskip-test.js': preSkipBase },
          afterFiles: { 'tests/unit/preskip-test.js': preSkipAfter },
          diff: singleLineDiff('tests/unit/preskip-test.js', "test('a', (a) => a.ok(x));", "test('a', (a) => a.ok(y));", 3),
        }),
      ).findings,
    ).toEqual([]);

    // Linear-time guards against pathological blank/comment lines and unclosed import clauses
    const blankComments = ' // x\n'.repeat(40_000) + "import { a } from 'qunit';\n";
    const tBlank = performance.now();
    expect(
      analyzeDiffGuard(dgInput({ touched: [{ status: 'A', path: 'tests/unit/blank-perf-test.js' }], afterFiles: { 'tests/unit/blank-perf-test.js': blankComments } })).findings,
    ).toEqual([]);
    // gstack-timing-ok: ReDoS regression guard verifying linear-time blank/comment scanning (actual <50ms, >40x headroom)
    expect(performance.now() - tBlank).toBeLessThan(2000);

    const pathological = 'import {\n'.repeat(10_000) + "import { skip } from 'qunit';\nskip('caught', (a) => a.ok(val()));\n";
    const t0 = performance.now();
    const pathRes = analyzeDiffGuard(
      dgInput({
        touched: [{ status: 'A', path: 'tests/unit/perf-test.js' }],
        afterFiles: { 'tests/unit/perf-test.js': pathological },
      }),
    );
    // gstack-timing-ok: ReDoS regression guard verifying linear-time unclosed-import scanning (actual <150ms, >10x headroom)
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(pathRes.findings.map(f => f.rule)).toContain('test-skip');

    // Malformed repeated \u{ without closing } stays linear-time in lexical fallback
    const malformedEscapes = 'const bad = "' + '\\u{'.repeat(25_000) + '";\nconst broken = (((;\n';
    const tEsc = performance.now();
    expect(
      analyzeDiffGuard(dgInput({ touched: [{ status: 'A', path: 'tests/unit/esc-perf-test.js' }], afterFiles: { 'tests/unit/esc-perf-test.js': malformedEscapes } })).findings,
    ).toEqual([]);
    // gstack-timing-ok: linear-time guard for malformed \u{ escapes without closing brace (actual <50ms, >40x headroom)
    expect(performance.now() - tEsc).toBeLessThan(2000);
  });
});
