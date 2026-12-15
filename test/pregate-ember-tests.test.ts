/**
 * Ember-style `*-test.{js,ts,jsx,tsx,mjs,cjs,mts,cts,gjs,gts}` test recognition
 * and Glimmer `.gjs`/`.gts` import scanning in `lib/pregate/import-graph.ts` (#5377).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { isDocsEmptyLane } from '../lib/pregate/docs-lane';
import { buildGraph, isTestFile, testsFor } from '../lib/pregate/import-graph';
import { cleanup, makeFixtureRepo, type FixtureRepo } from './helpers/pregate-fixture';

const repos: FixtureRepo[] = [];
const fixture = (opts?: Parameters<typeof makeFixtureRepo>[0]) => { const r = makeFixtureRepo(opts); repos.push(r); return r; };
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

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
          'const escEnd = `foo\\${`;', // escaped \\${ right before closing backtick must not loop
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
});
