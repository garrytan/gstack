import { afterEach, describe, expect, test } from 'bun:test';
import { buildGraph, isTestFile, testsFor } from '../lib/pregate/import-graph';
import { cleanup, makeFixtureRepo, type FixtureRepo } from './helpers/pregate-fixture';

const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

describe('Ember-style -test names (#5377)', () => {
  test('-test.* counts only inside test/ or tests/', () => {
    for (const f of ['tests/integration/components/foo-test.js', 'tests/unit/a-test.ts', 'tests/a-test.gjs', 'test/a-test.gts', 'pkg/tests/a-test.mjs']) expect(isTestFile(f)).toBe(true);
    for (const f of ['app/components/speed-test.js', 'tests/test-helper.js', 'tests/foo-test.json', 'contest/a-test.js']) expect(isTestFile(f)).toBe(false);
  });

  test('a -test file maps to itself and to the source it imports', () => {
    const name = 'tests/integration/components/foo-test.js';
    const repo = makeFixtureRepo({ baseFiles: { 'app/components/foo.js': 'export default 1;\n', [name]: "import foo from '../../../app/components/foo';\n" } });
    repos.push(repo);
    const graph = buildGraph(repo.work);
    expect(testsFor(graph, name).tests).toEqual([name]);
    expect(testsFor(graph, 'app/components/foo.js').tests).toEqual([name]);
  });
});
