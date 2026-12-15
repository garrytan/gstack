/**
 * Ember-style `*-test.{js,ts,jsx,tsx,mjs,cjs,mts,cts,gjs,gts}` test recognition
 * and Glimmer `.gjs`/`.gts` support across pregate modules (#5377).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { planLocalFallbackTests } from '../lib/checks-fallback';
import { analyzeDiffGuard, parseUnifiedDiff, splitCodeAndComments } from '../lib/pregate/checks/diff-guard';
import { detectRunner, planRuns } from '../lib/pregate/checks/lanes';
import { DEFAULT_DIFF_GUARD } from '../lib/pregate/config';
import { buildContext } from '../lib/pregate/context';
import { isDocsEmptyLane } from '../lib/pregate/docs-lane';
import { buildGraph, isTestFile, referencesIn, testsFor } from '../lib/pregate/import-graph';
import { draftConfig } from '../lib/pregate/init-draft';
import { selectLanes } from '../lib/pregate/lane-selection';
import type { PregateContext } from '../lib/pregate/types';
import { parseWorkflow } from '../lib/pregate/workflows';
import { cleanup, commit, makeFixtureRepo, type FixtureRepo } from './helpers/pregate-fixture';

const repos: FixtureRepo[] = [];
const dirs: string[] = [];
const fixture = (opts?: Parameters<typeof makeFixtureRepo>[0]) => { const r = makeFixtureRepo(opts); repos.push(r); return r; };
const ctxOf = (repo: FixtureRepo): PregateContext => {
  const loaded = buildContext({ repoRoot: repo.work, base: 'main', policyFrom: 'base', allowRepoCommands: false, env: { ...process.env, ...repo.env } });
  if ('refused' in loaded) throw new Error(loaded.refused.message);
  return loaded.ctx;
};
afterEach(() => {
  while (repos.length) cleanup(repos.pop()!);
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('Ember-style -test file recognition (#5377)', () => {
  // Value: protects=Ember tests named *-test.{js,ts,jsx,tsx,mjs,cjs,mts,cts,gjs,gts} under test/ or tests/ are recognized by pregate while non-test helpers and source files outside test trees stay excluded;
  //   fails_when=TEST_FILE_RE misses Ember -test names or over-matches helpers, bare -test names, or non-test directories;
  //   why_new=Ember repos failed every branch with PREGATE_NO_LANE (#5377); seam=none; no_claim=running ember test
  test('isTestFile matches *-test.{js,ts,jsx,tsx,mjs,cjs,mts,cts,gjs,gts} only inside test/ or tests/', () => {
    const positive = [
      'tests/integration/components/foo-test.js',
      'tests/unit/models/user-test.ts',
      'tests/acceptance/login-test.jsx',
      'tests/acceptance/login-test.tsx',
      'tests/integration/components/card-test.gjs',
      'test/integration/components/card-test.gts',
      'test/foo-test.js',
      'tests/foo-test.ts',
      'pkg/tests/a-test.mjs',
      'pkg/test/a-test.cjs',
      'packages/ui/tests/unit/btn-test.mts',
      'packages/ui/test/unit/btn-test.cts',
      'tests/unit/multi-word-name-test.gjs',
    ];
    for (const f of positive) expect(isTestFile(f), f).toBe(true);

    const negative = [
      'app/components/speed-test.js',
      'app/components/foo-test.gjs',
      'src/utils/a-test.ts',
      'speed-test.js',
      'contest/a-test.js',
      'my-tests/a-test.js',
      'spec/a-test.js',
      '__tests__/a-test.js',
      'tests/test-helper.js',
      'tests/pre-test-helper.ts',
      'test/helpers/pre-test-helper.ts',
      'tests/test-utils.ts',
      'test/test-utils.js',
      'tests/test.js',
      'tests/-test.js',
      'tests/unit/-test.ts',
      'tests/foo-test.json',
      'tests/foo-test.md',
      'tests/foo-test.d.ts',
      'tests/foo-test.js.map',
      'tests/foo-test/helper.js',
      'tests/foo-test.gjsx',
      'tests/foo-test.mgjs',
      'tests/foo_test.js',
    ];
    for (const f of negative) expect(isTestFile(f), f).toBe(false);
  });

  // Value: protects=Ember -test files select themselves, map imported app modules, join mixed dependencies declarations, and record goneSubjects on deletion while helpers stay non-tests;
  //   fails_when=buildGraph or testsFor drops Ember -test files or treats test-helper/pre-test-helper as runnable tests;
  //   why_new=covers direct imports, mixed -test/.test declarations, and removed-test subjects (#5377); seam=none; no_claim=running node --test or ember test
  test('buildGraph and testsFor map -test files, mixed declarations, and goneSubjects without treating helpers as tests', () => {
    const emberTest = 'tests/integration/components/foo-test.js';
    const dotTest = 'tests/unit/other.test.js';
    const repo = fixture({
      baseFiles: {
        'app/components/foo.js': 'export default 1;\n',
        'app/components/bar.js': 'export default 2;\n',
        'tests/test-helper.js': 'export function setup() {}\n',
        'tests/pre-test-helper.ts': 'export const helper = true;\n',
        [emberTest]: "import foo from '../../../app/components/foo';\nexport { foo };\n",
        [dotTest]: 'export const ok = true;\n',
      },
    });
    const graph = buildGraph(repo.work, {
      declarations: { 'app/components/bar.js': [emberTest, dotTest] },
      extraFiles: ['tests/unit/deleted-test.js'],
      goneSources: new Map([['tests/unit/deleted-test.js', "import foo from '../../app/components/foo';\nexport { foo };\n"]]),
    });

    expect(graph.tests.has(emberTest)).toBe(true);
    expect(graph.tests.has('tests/test-helper.js')).toBe(false);
    expect(graph.tests.has('tests/pre-test-helper.ts')).toBe(false);
    expect(testsFor(graph, emberTest).tests).toEqual([emberTest]);
    expect(testsFor(graph, 'app/components/foo.js').tests).toEqual([emberTest]);
    expect(testsFor(graph, 'app/components/bar.js').tests).toEqual([emberTest, dotTest]);
    expect(graph.goneSubjects?.get('tests/unit/deleted-test.js')).toEqual(['app/components/foo.js']);
  });

  // Value: protects=Glimmer .gjs/.gts tests and components with <template> tags resolve transitive imports, type imports, re-exports, and dynamic imports without being misclassified as docs;
  //   fails_when=SOURCE_EXT skips .gjs/.gts, RESOLVE_EXT fails extensionless .gjs/.gts imports, or class-body/Handlebars <template> syntax breaks import scanning;
  //   why_new=Bun.Transpiler throws on Glimmer class-body and Handlebars @arg <template> syntax; seam=none; no_claim=full Glimmer compilation
  test('.gjs and .gts files scan imports across class-body and Handlebars <template> blocks and are never empty-lane docs', () => {
    const gtsTest = 'tests/integration/components/card-test.gts';
    const repo = fixture({
      baseFiles: {
        'app/types/card.ts': 'export interface CardArgs { title: string }\n',
        'app/components/leaf.gts': 'export default <template><span>leaf</span></template>;\n',
        'app/components/reexported.gjs': 'export default <template><b>re</b></template>;\n',
        'app/components/lazy.gts': 'export default <template><i>lazy</i></template>;\n',
        'app/components/dir-comp/index.gts': 'export default <template><u>dir</u></template>;\n',
        'app/components/side.js': 'export const side = 1;\n',
        'app/components/after-slash.js': 'export default 1;\n',
        'app/components/re-a.js': 'export default 1;\n',
        'app/components/re-b.js': 'export default 2;\n',
        'app/components/after-tick.js': 'export default 3;\n',
        'app/components/after-class.js': 'export default 4;\n',
        'app/components/fake.js': 'export const fake = 1;\n',
        'app/components/card.gjs': [
          "import Component from '@glimmer/component';",
          "import Leaf from './leaf.gjs';",
          "import DirComp from './dir-comp';",
          "export { default as Reexported } from './reexported';",
          "import './side';",
          '// import Fake1 from "./fake";',
          '/* import Fake2 from "./fake"; */',
          'const s1 = "; import Fake3 from \'./fake\'";',
          'const s2 = "<template>";',
          'const tpl = `\nimport Fake4 from "./fake";\n\\${notInterp}\n${1 ? `a` : `b`}\n<template>`;',
          'const escEnd = `foo\\${`;',
          'const re = /<template>/;',
          'const slashRe = /https?:\\/\\//; import AfterSlash from \'./after-slash\';',
          'const tickRe = /`/; import AfterTick from \'./after-tick\';',
          'const clsRe = /[/\'"`]/; import AfterClass from \'./after-class\';',
          'const ratio = 10 / 2 / 5;',
          'export const loadCond = s => /\'/.test(s) ? import("./re-a") : import("./re-b");',
          'export default class Card extends Component {',
          '  <template>',
          '    <div @arg={{this.val}} ...attributes>',
          '      import Fake5 from "./fake";',
          '      <Leaf />',
          '    </div>',
          '  </template>',
          '}',
          'export const from = "./fake";',
          'export const loadLazy = () => import(/* chunk */\n  "./lazy",\n  { with: { type: "javascript" } }\n);',
          '',
        ].join('\n'),
        [gtsTest]: [
          "import { module, test } from 'qunit';",
          "import type { CardArgs } from '../../../app/types/card';",
          "import Card from '../../../app/components/card';",
          "module('card', function () {",
          "  test('renders', async function () {",
          '    const args: CardArgs = { title: "hi" };',
          '    await render(<template><Card @args={{args}} ...attributes /></template>);',
          '  });',
          '});',
          '',
        ].join('\n'),
      },
    });

    const graph = buildGraph(repo.work);
    expect(testsFor(graph, gtsTest).tests).toEqual([gtsTest]);
    expect(testsFor(graph, 'app/components/card.gjs').tests).toEqual([gtsTest]);
    expect(testsFor(graph, 'app/components/leaf.gts').tests).toEqual([gtsTest]);
    expect(testsFor(graph, 'app/components/reexported.gjs').tests).toEqual([gtsTest]);
    expect(testsFor(graph, 'app/components/side.js').tests).toEqual([gtsTest]);
    expect(testsFor(graph, 'app/components/after-slash.js').tests).toEqual([gtsTest]);
    expect(testsFor(graph, 'app/components/re-a.js').tests).toEqual([gtsTest]);
    expect(testsFor(graph, 'app/components/re-b.js').tests).toEqual([gtsTest]);
    expect(testsFor(graph, 'app/components/after-tick.js').tests).toEqual([gtsTest]);
    expect(testsFor(graph, 'app/components/after-class.js').tests).toEqual([gtsTest]);
    expect(testsFor(graph, 'app/components/dir-comp/index.gts').tests).toEqual([gtsTest]);
    expect(testsFor(graph, 'app/components/lazy.gts').tests).toEqual([gtsTest]);
    expect(testsFor(graph, 'app/types/card.ts').tests).toEqual([gtsTest]);
    expect(testsFor(graph, 'app/components/fake.js').tests).toEqual([]);
    expect(isDocsEmptyLane('app/components/card.gjs')).toBe(false);
    expect(isDocsEmptyLane('app/components/leaf.gts')).toBe(false);
  });

  // Value: protects=glimmerImports handles tagged/subsequent template-literal regexes, postfix ++/--, export default regex, property-access keywords, nested <template>, /* comment */<template>, control-flow parens before regex, TS postfix non-null !, and interpolation-free template dynamic imports;
  //   fails_when=glimmerImports misclassifies regex vs division, exits nested <template> early, skips /* */<template>, or misses template-literal import()/require();
  //   why_new=covers Pass-1 CRITICAL scanner edge cases in lib/pregate/import-graph.ts; seam=none; no_claim=full TS/Glimmer AST parsing
  test('glimmerImports handles regex/division, nested <template>, control-flow, postfix !, and template dynamic imports', () => {
    const gtsTest = 'tests/unit/edge-cases-test.gts';
    const repo = fixture({
      baseFiles: {
        'app/a.js': 'export const a = 1;\n',
        'app/b.js': 'export const b = 2;\n',
        'app/c.js': 'export const c = 3;\n',
        'app/d.js': 'export const d = 4;\n',
        'app/e.js': 'export const e = 5;\n',
        'app/f.js': 'export const f = 6;\n',
        'app/g.js': 'export const g = 7;\n',
        'app/h.js': 'export const h = 8;\n',
        'app/i.js': 'export const i = 9;\n',
        'app/j.js': 'export const j = 10;\n',
        'app/k.js': 'export const k = 11;\n',
        'app/l.js': 'export const l = 12;\n',
        'app/edge.gts': [
          'const t1 = tag`${/`/.test(x)}`;',
          "import { a } from './a';",
          'const t2 = `${x}${/`/.test(y)}`;',
          "import { b } from './b';",
          'let n = 0; const d1 = n++ / 2; // `unclosed',
          "import { c } from './c';",
          'export default /\'/.test(x);',
          "import { d } from './d';",
          'const p1 = obj.return / 2; // `unclosed',
          "import { e } from './e';",
          'const p2 = obj?.default / 2; // `unclosed',
          "import { f } from './f';",
          'const cmp = x < y;',
          'const nested = <template><template id="row">x</template>don\'t</template>;',
          "import { g } from './g';",
          'const afterComment = /* note */<template>can\'t</template>;',
          "import { h } from './h';",
          'if (ok) /`/.test(x);',
          "import { i } from './i';",
          'const nn = val! / 2; // `unclosed',
          "import { j } from './j';",
          'const loadK = () => import(`./k`);',
          'const loadL = () => require(`./l`);',
          '',
        ].join('\n'),
        [gtsTest]: "import '../../app/edge';\n",
      },
    });
    const graph = buildGraph(repo.work);
    for (const letter of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l']) {
      expect(testsFor(graph, `app/${letter}.js`).tests, `app/${letter}.js`).toEqual([gtsTest]);
    }
  });

  // Value: protects=glimmerImports stays strictly linear-time on pathological unclosed /[, unclosed <template>, repeated import {, and large slash-bearing files;
  //   fails_when=glimmerImports exhibits quadratic CPU blowup on unclosed regex classes, unclosed <template>, ReDoS in GLIMMER_IMPORT_FROM, or rope-string flattening;
  //   why_new=guards against O(N^2) CPU DoS findings in lib/pregate/import-graph.ts; seam=none; no_claim=sub-millisecond microbenchmarking
  test('glimmerImports stays linear-time on pathological inputs', () => {
    const files = new Set(['app/big.gts', 'app/target.js']);
    const dirs = new Set(['app']);
    const cases: Array<[string, string]> = [
      ['unclosed-regex-class', '/['.repeat(20_000) + "\nimport './target';\n"],
      ['unclosed-template', '<template>'.repeat(20_000) + "\nimport './target';\n"],
      ['redos-import-brace', 'import {\n'.repeat(40_000) + "import './target';\n"],
      ['rope-flatten-slashes', 'const x = a / b;\n'.repeat(25_000) + "import './target';\n"],
    ];
    for (const [name, src] of cases) {
      const start = performance.now();
      const refs = referencesIn(files, dirs, 'app/big.gts', src);
      const elapsed = performance.now() - start;
      expect(elapsed, `${name} took ${elapsed.toFixed(1)}ms`).toBeLessThan(500);
      if (name !== 'unclosed-template') {
        expect(refs.some(r => r.target === 'app/target.js'), name).toBe(true);
      }
    }
  });

  // Value: protects=deleting an Ember *-test.{gjs,gts} file waives cleanly in selectLanes when no subject loses coverage and resolves .gjs/.gts imports;
  //   fails_when=OTHER_EXT or RESOLVED_IMPORTS in lib/pregate/lane-selection.ts omits g[jt]s;
  //   why_new=prevents false PREGATE_NO_LANE on deleted/renamed Glimmer tests; seam=none; no_claim=running deleted tests
  test('selectLanes waives deleted *-test.gts whose subject keeps coverage', () => {
    const repo = fixture({
      pregate: null,
      baseFiles: {
        'app/components/card.gts': 'export default <template><div>card</div></template>;\n',
        'tests/unit/card-old-test.gts': "import Card from '../../app/components/card';\nexport { Card };\n",
        'tests/unit/card-new-test.gts': "import Card from '../../app/components/card';\nexport { Card };\n",
      },
    });
    commit(repo, { 'tests/unit/card-old-test.gts': null }, 'remove duplicate ember test');
    const sel = selectLanes(ctxOf(repo));
    expect(sel.noLane).toEqual([]);
    expect(sel.removed.map(r => r.file)).toEqual(['tests/unit/card-old-test.gts']);
    expect(sel.removed[0]?.lostCoverage).toEqual([]);
  });

  // Value: protects=lanes.ts, init-draft.ts, and checks-fallback.ts route .gjs/.gts tests to vitest/jest (never bun test or node --test), keep them in declaredRunnerFiles and nested package lookup, and classify them in drafts/fallbacks;
  //   fails_when=g[jt]s tests are silently dropped by declaredRunnerFiles, misrouted to bun test, missed in nested package lookup, or misclassified as other;
  //   why_new=covers cross-cutting runner selection and fallback planning for Glimmer tests; seam=none; no_claim=executing vitest or jest binaries
  test('detectRunner, planRuns, draftConfig, and planLocalFallbackTests handle .gjs/.gts tests safely', () => {
    const repoDeclared = fixture({
      pregate: { runner: 'npx vitest run {files}' },
      baseFiles: {
        'package.json': JSON.stringify({ devDependencies: { vitest: '^2.0.0' } }),
        'tests/unit/card-test.gts': 'export default <template></template>;\n',
      },
    });
    commit(repoDeclared, { 'tests/unit/card-test.gts': 'export default <template>v2</template>;\n' });
    const planDeclared = planRuns(ctxOf(repoDeclared), ['tests/unit/card-test.gts']);
    expect(planDeclared.dropped ?? []).toEqual([]);
    expect(planDeclared.groups).toEqual([{ runner: 'npx vitest run {files}', cwd: '', files: ['tests/unit/card-test.gts'] }]);

    const repoBunVitest = fixture({
      pregate: null,
      baseFiles: {
        'package.json': JSON.stringify({ devDependencies: { vitest: '^2.0.0' } }),
        'bun.lock': '# bun lockfile\n',
        'tests/unit/card-test.gts': 'export default <template></template>;\n',
        'tests/unit/util-test.ts': 'export const ok = true;\n',
      },
    });
    commit(repoBunVitest, { 'tests/unit/card-test.gts': 'export default <template>v2</template>;\n' });
    const ctxBunVitest = ctxOf(repoBunVitest);
    expect(detectRunner(ctxBunVitest, ['tests/unit/card-test.gts'])).toBe('npx vitest run {files}');
    expect(detectRunner(ctxBunVitest, ['tests/unit/util-test.ts', 'tests/unit/card-test.gts'])).toBe('npx vitest run {files}');

    const repoBunOnly = fixture({
      pregate: null,
      baseFiles: {
        'package.json': JSON.stringify({ name: 'app' }),
        'bun.lock': '# bun lockfile\n',
        'tests/unit/card-test.gts': 'export default <template></template>;\n',
        'tests/unit/util-test.ts': 'export const ok = true;\n',
      },
    });
    commit(repoBunOnly, { 'tests/unit/card-test.gts': 'export default <template>v2</template>;\n' });
    const ctxBunOnly = ctxOf(repoBunOnly);
    expect(detectRunner(ctxBunOnly, ['tests/unit/card-test.gts'])).toBeNull();
    const planMixed = planRuns(ctxBunOnly, ['tests/unit/util-test.ts', 'tests/unit/card-test.gts']);
    expect(planMixed.groups).toEqual([{ runner: 'bun test {files}', cwd: '', files: ['tests/unit/util-test.ts'] }]);
    expect(planMixed.unclaimed).toEqual(['tests/unit/card-test.gts']);

    const repoNested = fixture({
      pregate: null,
      baseFiles: {
        'package.json': JSON.stringify({ name: 'root' }),
        'packages/ui/package.json': JSON.stringify({ devDependencies: { vitest: '^2.0.0' } }),
        'packages/ui/tests/card-test.gts': 'export default <template></template>;\n',
      },
    });
    commit(repoNested, { 'packages/ui/tests/card-test.gts': 'export default <template>v2</template>;\n' });
    const planNested = planRuns(ctxOf(repoNested), ['packages/ui/tests/card-test.gts']);
    expect(planNested.groups).toEqual([{ runner: 'npx vitest run {files}', cwd: 'packages/ui', files: ['tests/card-test.gts'] }]);

    const pureGtsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-ember-draft-'));
    dirs.push(pureGtsDir);
    fs.mkdirSync(path.join(pureGtsDir, 'app'), { recursive: true });
    fs.mkdirSync(path.join(pureGtsDir, 'tests/unit'), { recursive: true });
    fs.writeFileSync(path.join(pureGtsDir, 'package.json'), JSON.stringify({ devDependencies: { vitest: '^2.0.0' } }));
    fs.writeFileSync(path.join(pureGtsDir, 'app/card.gts'), 'export default <template></template>;\n');
    fs.writeFileSync(path.join(pureGtsDir, 'tests/unit/card-test.gts'), "import '../../app/card';\n");
    spawnSync('git', ['init', '-q'], { cwd: pureGtsDir, timeout: 30_000 });
    spawnSync('git', ['add', '-A'], { cwd: pureGtsDir, timeout: 30_000 });
    const draft = draftConfig(pureGtsDir);
    expect(draft.languages.map(l => l.language)).toEqual(['typescript']);
    expect(draft.runnerNote).toContain('javascript tests detected at run time: npx vitest run {files}');

    const repoFallback = fixture({
      pregate: null,
      baseFiles: {
        'package.json': JSON.stringify({ devDependencies: { vitest: '^2.0.0' } }),
        'app/card.gts': 'export default <template><div/></template>;\n',
        'tests/unit/card-test.gts': "import '../../app/card';\n",
      },
    });
    commit(repoFallback, { 'app/card.gts': 'export default <template><span>changed</span></template>;\n' });
    const pyRunner = { kind: 'ecosystem-default' as const, source: 'pyproject.toml', command: 'pytest' };
    const fbPlan = planLocalFallbackTests(ctxOf(repoFallback), pyRunner);
    expect(fbPlan.extraRunners).toEqual(['npx vitest run {files}']);
  });

  // Value: protects=workflows.ts recognizes Ember *-test.* paths, .gjs/.gts test paths, and ember test/exam/qunit commands;
  //   fails_when=TEST_FILE or TEST_COMMAND in lib/pregate/workflows.ts ignores Ember test commands or filenames;
  //   why_new=allows CI workflow discovery to map Ember/Glimmer jobs cleanly; seam=none; no_claim=running GitHub Actions
  test('parseWorkflow discovers ember test/exam/qunit jobs and Ember *-test.{ts,gts} file references', () => {
    const yaml = [
      'name: CI',
      'on: [pull_request]',
      'jobs:',
      '  ember-tests:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: npx ember test --path=tests/unit/card-test.gts',
      '  qunit-exam:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: pnpm exec ember exam',
      '',
    ].join('\n');
    const lanes = parseWorkflow('.github/workflows/ci.yml', yaml);
    expect(lanes.map(l => l.job)).toEqual(['ember-tests', 'qunit-exam']);
    expect(lanes.every(l => l.runsTests)).toBe(true);
    expect(lanes[0]?.testFiles).toEqual(['tests/unit/card-test.gts']);
  });

  // Value: protects=diff-guard inspects .gjs/.gts files, masks nested <template> blocks so apostrophes/backticks neither cause false assertion-hollowing nor bypass test-skip/lint-disable, and strips -test.* in testStem for split detection;
  //   fails_when=CODE_EXT/JS_EXT omits g[jt]s, splitCodeAndComments misparses <template> text as JS strings/template literals, or testStem fails to recognize Ember *-test.* splits;
  //   why_new=closes diff-guard blind spot and bypass on Glimmer tests and Ember test file splits; seam=none; no_claim=full Glimmer parser
  test('diff-guard handles .gjs/.gts <template> masking, bypass detection, and Ember -test split relocation', () => {
    const gtsBypass = [
      "import { test } from 'qunit';",
      "test('renders', async function (assert) {",
      '  await render(<template><template id="row">x</template><p>don\'t `break</p></template>);',
      '  // @ts-ignore',
      "  test.skip('hidden', () => {});",
      '  assert.ok(true);',
      '});',
      '',
    ].join('\n');
    const split = splitCodeAndComments(gtsBypass, 'tests/unit/card-test.gts');
    expect(split.comments[3]).toContain('@ts-ignore');
    expect(split.code[4]).toContain('test.skip');
    expect(split.code[5]).toContain('assert.ok');

    const baseGts = [
      "import { test } from 'qunit';",
      "test('renders', async function (assert) {",
      '  await render(<template><p>ok</p></template>);',
      '  assert.ok(true);',
      '});',
      '',
    ].join('\n');
    const diffText = [
      'diff --git a/tests/unit/card-test.gts b/tests/unit/card-test.gts',
      '--- a/tests/unit/card-test.gts',
      '+++ b/tests/unit/card-test.gts',
      '@@ -1,5 +1,7 @@',
      " import { test } from 'qunit';",
      " test('renders', async function (assert) {",
      '-  await render(<template><p>ok</p></template>);',
      '+  await render(<template><template id="row">x</template><p>don\'t `break</p></template>);',
      '+  // @ts-ignore',
      "+  test.skip('hidden', () => {});",
      '   assert.ok(true);',
      ' });',
      '',
    ].join('\n');
    const res = analyzeDiffGuard({
      touched: [{ path: 'tests/unit/card-test.gts', status: 'M', uncommitted: false }],
      diffs: parseUnifiedDiff(diffText),
      baseFiles: new Map([['tests/unit/card-test.gts', baseGts]]),
      afterFiles: new Map([['tests/unit/card-test.gts', gtsBypass]]),
      trailers: {},
      config: DEFAULT_DIFF_GUARD,
    });
    expect(res.findings.some(f => f.rule === 'lint-disable')).toBe(true);
    expect(res.findings.some(f => f.rule === 'test-skip')).toBe(true);

    // Legitimate edit adding apostrophe/backtick inside <template> with an assertion must not trigger false assertion-hollowing
    const baseClean = [
      "import { test } from 'qunit';",
      "test('renders', async function (assert) {",
      '  await render(<template><p>ok</p></template>);',
      "  assert.dom('p').hasText('ok');",
      '});',
      '',
    ].join('\n');
    const afterClean = [
      "import { test } from 'qunit';",
      "test('renders', async function (assert) {",
      "  await render(<template><p>don't break `code`</p></template>);",
      '  assert.dom(\'p\').hasText("don\'t break");',
      '});',
      '',
    ].join('\n');
    const cleanDiff = [
      'diff --git a/tests/unit/card-test.gts b/tests/unit/card-test.gts',
      '--- a/tests/unit/card-test.gts',
      '+++ b/tests/unit/card-test.gts',
      '@@ -2,4 +2,4 @@',
      " test('renders', async function (assert) {",
      '-  await render(<template><p>ok</p></template>);',
      "-  assert.dom('p').hasText('ok');",
      "+  await render(<template><p>don't break `code`</p></template>);",
      '+  assert.dom(\'p\').hasText("don\'t break");',
      ' });',
      '',
    ].join('\n');
    const cleanRes = analyzeDiffGuard({
      touched: [{ path: 'tests/unit/card-test.gts', status: 'M', uncommitted: false }],
      diffs: parseUnifiedDiff(cleanDiff),
      baseFiles: new Map([['tests/unit/card-test.gts', baseClean]]),
      afterFiles: new Map([['tests/unit/card-test.gts', afterClean]]),
      trailers: {},
      config: DEFAULT_DIFF_GUARD,
    });
    expect(cleanRes.findings).toEqual([]);

    const baseOld = [
      "test('first', (assert) => { assert.ok(1); });",
      "test('second', (assert) => { assert.ok(2); });",
      '',
    ].join('\n');
    const partA = "test('renamed first', (assert) => { assert.ok(1); });\n";
    const partB = "test('renamed second', (assert) => { assert.ok(2); });\n";
    const splitRes = analyzeDiffGuard({
      touched: [
        { path: 'tests/unit/card-test.ts', status: 'D', uncommitted: false },
        { path: 'tests/unit/card-a-test.ts', status: 'A', uncommitted: false },
        { path: 'tests/unit/card-b-test.ts', status: 'A', uncommitted: false },
      ],
      diffs: new Map(),
      baseFiles: new Map([['tests/unit/card-test.ts', baseOld]]),
      afterFiles: new Map([
        ['tests/unit/card-a-test.ts', partA],
        ['tests/unit/card-b-test.ts', partB],
      ]),
      trailers: {},
      config: DEFAULT_DIFF_GUARD,
    });
    expect(splitRes.findings).toEqual([]);

    const start = performance.now();
    splitCodeAndComments('<template>'.repeat(20_000), 'tests/unit/big-test.gts');
    expect(performance.now() - start).toBeLessThan(500);
  });
});
