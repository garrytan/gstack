/**
 * A test a branch removes (deleted, or the old name of a rename) owes no lane
 * when nothing remaining imports it (issue #3529, gbrain#7829); any other
 * removal, a renamed source's old name included, owes what an edit owes, as on
 * main. Each waived test prints a visible `removed (no lane owed): <path> — <why>`
 * line: it runs the tests of files that still name it, and a deleted test runs
 * its owning suite (the remaining tests of the files it exercised) or says which
 * subjects lost their last test; a modified file whose only test was deleted
 * still fails, and an unreadable deleted test fails closed.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { extractMarkdownLinkTargets, resolveMarkdownTarget } from '../lib/pregate/lane-selection';
import { BASE_PREGATE, cleanup, commit, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/pregate-fixture';

const repos: FixtureRepo[] = [];
const fixture = (opts?: Parameters<typeof makeFixtureRepo>[0]) => { const r = makeFixtureRepo(opts); repos.push(r); return r; };
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

const UTIL_V2 = "const test = require('node:test');\nconst assert = require('node:assert');\nconst { add } = require('../lib/util.js');\ntest('adds again', () => assert.strictEqual(add(2, 2), 4));\n";

function lanes(repo: FixtureRepo) {
  const r = runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', '--stage', 'tests']);
  const out = JSON.parse(fs.readFileSync(path.join(repo.work, '.gstack/tmp/pregate.json'), 'utf8'));
  const check = out.checks.find((c: { id: string }) => c.id === 'lanes');
  const lines: string[] = check.lines ?? [];
  return { status: r.status, check, lines, removed: lines.filter(l => l.startsWith('removed (no lane owed): ')), ran: lines.find(l => l.startsWith('ran: ')) ?? '' };
}

function move(repo: FixtureRepo, from: string, to: string, edit?: [string, (text: string) => string]) {
  repo.git('mv', from, to);
  if (edit) { const file = path.join(repo.work, edit[0]); fs.writeFileSync(file, edit[1](fs.readFileSync(file, 'utf8'))); }
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', 'move');
}

describe('removed paths in lanes (#3529)', () => {
  test('a deleted test runs its owning suite: the remaining tests of the files it exercised', () => {
    const repo = fixture({ baseFiles: { 'test/util-v2.test.js': UTIL_V2 } });
    commit(repo, { 'test/util.test.js': null });
    const r = lanes(repo);
    expect(r.check.code).not.toBe('PREGATE_NO_LANE');
    expect(r.check.status).toBe('pass');
    expect(r.removed).toEqual(['removed (no lane owed): test/util.test.js — owning suite runs: test/util-v2.test.js']);
    expect(r.ran).toContain('test/util-v2.test.js');
    expect(r.ran).not.toContain("'test/util.test.js'");
    expect(r.check.detail).toContain('1 removed path(s)');
  });

  test('deleting the only test of a file says coverage removed, in the line and in the detail', () => {
    const repo = fixture();
    commit(repo, { 'test/util.test.js': null });
    const r = lanes(repo);
    expect(r.check.status).toBe('pass');
    expect(r.removed).toEqual(['removed (no lane owed): test/util.test.js — coverage removed: lib/util.js has no remaining test']);
    expect(r.check.detail).toContain('1 removed path(s); 1 subject(s) lost their last test');
  });

  test('deleting a file and its test together waives the test; the deleted file still owes a lane', () => {
    const repo = fixture();
    commit(repo, { 'test/util.test.js': null, 'lib/util.js': null });
    const r = lanes(repo);
    expect(r.check.code).toBe('PREGATE_NO_LANE');
    expect(r.check.detail).toContain('1 touched file(s) with no test lane: lib/util.js');
    expect(r.removed).toEqual(['removed (no lane owed): test/util.test.js — it exercised no file still in the tree']);
    expect(r.check.detail).not.toContain('lost their last test');
  });

  test('a renamed test runs under its new name; its old name is noted', () => {
    const repo = fixture();
    move(repo, 'test/util.test.js', 'test/util2.test.js');
    const r = lanes(repo);
    expect(r.check.status).toBe('pass');
    expect(r.removed).toEqual(['removed (no lane owed): test/util.test.js — old name of test/util2.test.js']);
    expect(r.ran).toContain('test/util2.test.js');
  });

  test('an unstaged deletion behaves like a committed one: the missing test is never selected', () => {
    const repo = fixture({ baseFiles: { 'test/util-v2.test.js': UTIL_V2 } });
    fs.rmSync(path.join(repo.work, 'test/util.test.js'));
    const r = lanes(repo);
    expect(r.check.status).toBe('pass');
    expect(r.removed).toEqual(['removed (no lane owed): test/util.test.js — owning suite runs: test/util-v2.test.js']);
    expect(r.ran).not.toContain("'test/util.test.js'");
  });

  test('a deleted executable test is read at its merge-base mode', () => {
    const repo = fixture({ baseFiles: { 'test/util-v2.test.js': UTIL_V2 } });
    fs.chmodSync(path.join(repo.work, 'test/util.test.js'), 0o755);
    repo.git('add', '-A'); repo.git('commit', '-q', '-m', 'exec'); repo.git('push', '-q', 'origin', 'HEAD:main');
    commit(repo, { 'test/util.test.js': null });
    const r = lanes(repo);
    expect(r.check.status).toBe('pass');
    expect(r.removed).toEqual(['removed (no lane owed): test/util.test.js — owning suite runs: test/util-v2.test.js']);
  });

  test('a shared test helper the deleted test imported selects no suite and never reads as lost coverage', () => {
    const helper = "exports.check = (a, b) => a === b;\n";
    const usesHelper = "const test = require('node:test');\nconst { check } = require('./helpers/h.js');\ntest('helper', () => check(1, 1));\n";
    const util = "const test = require('node:test');\nconst assert = require('node:assert');\nconst { check } = require('./helpers/h.js');\nconst { add } = require('../lib/util.js');\ntest('adds', () => assert.ok(check(add(1, 2), 3)));\n";
    const repo = fixture({ baseFiles: { 'test/helpers/h.js': helper, 'test/helper-user.test.js': usesHelper, 'test/util.test.js': util, 'test/util-v2.test.js': UTIL_V2 } });
    commit(repo, { 'test/util.test.js': null });
    const r = lanes(repo);
    expect(r.removed).toEqual(['removed (no lane owed): test/util.test.js — owning suite runs: test/util-v2.test.js']);
    expect(r.ran).not.toContain('helper-user');
  });

  test('a deleted test named after a bin/ entrypoint reports that bin when it loses its last test', () => {
    const repo = fixture({ baseFiles: { 'bin/gstack-foo': '#!/bin/sh\necho foo\n', 'test/gstack-foo.test.js': "const test = require('node:test');\ntest('foo', () => {});\n" } });
    commit(repo, { 'test/gstack-foo.test.js': null });
    expect(lanes(repo).removed).toEqual(['removed (no lane owed): test/gstack-foo.test.js — coverage removed: bin/gstack-foo has no remaining test']);
  });

  test('a file declared no lane needed never reads as lost coverage', () => {
    const repo = fixture({ pregate: { ...BASE_PREGATE, dependencies: { ...BASE_PREGATE.dependencies, 'lib/util.js': [] } } });
    commit(repo, { 'test/util.test.js': null });
    const r = lanes(repo);
    expect(r.check.status).toBe('pass');
    expect(r.removed).toEqual(['removed (no lane owed): test/util.test.js — its files keep indirect or declared coverage']);
    expect(r.check.detail).not.toContain('lost their last test');
  });

  test('the owning suite is the tests that exercise the same files directly, not every test that reaches them', () => {
    const wrap = "exports.addTwice = (a) => require('./util.js').add(a, a);\n";
    const wrapTest = "const test = require('node:test');\nconst assert = require('node:assert');\nconst { addTwice } = require('../lib/wrap.js');\ntest('twice', () => assert.strictEqual(addTwice(2), 4));\n";
    const repo = fixture({ baseFiles: { 'lib/wrap.js': wrap, 'test/wrap.test.js': wrapTest, 'test/util-v2.test.js': UTIL_V2 } });
    commit(repo, { 'test/util.test.js': null });
    const r = lanes(repo);
    expect(r.removed).toEqual(['removed (no lane owed): test/util.test.js — owning suite runs: test/util-v2.test.js']);
    expect(r.ran).not.toContain('test/wrap.test.js');
  });

  test('a test renamed to a non-test path is accounted for like a deleted test', () => {
    const repo = fixture();
    move(repo, 'test/util.test.js', 'docs/util-notes.md');
    expect(lanes(repo).removed).toEqual(['removed (no lane owed): test/util.test.js — coverage removed: lib/util.js has no remaining test']);
  });

  describe('negative controls', () => {
    test('deleting every file of a fixture directory a remaining test reads selects that test', () => {
      const reader = "const test = require('node:test');\nconst fs = require('node:fs');\ntest('reads the fixture dir', () => { fs.readdirSync('test/fixtures/data'); });\n";
      const repo = fixture({ baseFiles: { 'test/fixtures/data/a.json': '{}\n', 'test/fixtures/data/b.json': '{}\n', 'test/fixture-dir.test.js': reader } });
      commit(repo, { 'test/fixtures/data/a.json': null, 'test/fixtures/data/b.json': null });
      const r = lanes(repo);
      expect(r.removed).toEqual([]);
      expect(r.ran).toContain('test/fixture-dir.test.js');
    });

    test.each(['package.json', '.github/workflows/windows.yml', 'test/golden/digest.txt'])('deleting %s owes what editing it owes: PREGATE_NO_LANE', file => {
      const repo = fixture();
      commit(repo, { [file]: null });
      const r = lanes(repo);
      expect(r.check.code).toBe('PREGATE_NO_LANE');
      expect(r.check.detail).toContain(file);
      expect(r.removed).toEqual([]);
    });

    test('a deleted source file a remaining config still names fails closed', () => {
      const repo = fixture({ baseFiles: { 'scripts/setup.js': "console.log('setup');\n", 'bunfig.toml': '[test]\npreload = ["./scripts/setup.js"]\n' } });
      commit(repo, { 'scripts/setup.js': null });
      const r = lanes(repo);
      expect(r.check.code).toBe('PREGATE_NO_LANE');
      expect(r.check.detail).toContain('scripts/setup.js');
    });

    test('a deleted test that remaining code still imports fails closed', () => {
      const repo = fixture({ baseFiles: { 'lib/uses-test.js': "exports.cases = require('../test/util.test.js');\n" } });
      commit(repo, { 'test/util.test.js': null });
      const r = lanes(repo);
      expect(r.check.code).toBe('PREGATE_NO_LANE');
      expect(r.removed).toEqual([]);
      const why = runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', '--stage', 'tests', '--explain']);
      expect(`${why.out}${why.err}`).toContain('test/util.test.js: removed, but still imported by lib/uses-test.js');
    });

    const GO_MOD = 'module example.com/demo\n\ngo 1.22\n';
    const NOT_A_TEST = 'removed, but only a removed test is waived; any other removal owes what an edit owes';
    test.each([
      ['a file nothing references', { 'lib/orphan.js': 'exports.o = 1;\n' }, 'lib/orphan.js'],
      ['a file untested code imports without an extension', { 'src/d.ts': 'export const d = 1;\n', 'src/u.ts': "import { d } from './d';\nexport const u = d + 1;\n" }, 'src/d.ts'],
      ['a module untested code imports by its dotted name', { 'pkg/__init__.py': '', 'pkg/m.py': 'X = 1\n', 'app.py': 'from pkg import m\nprint(m.X)\n' }, 'pkg/m.py'],
      ['a module run by its dotted name', { 'tools/__init__.py': '', 'tools/cli.py': 'print(1)\n', 'Makefile': 'run:\n\tpython3 -m tools.cli\n' }, 'tools/cli.py'],
      ['a Go file its package still uses', { 'go.mod': GO_MOD, 'pkg/value.go': 'package pkg\n\nfunc value() int { return 1 }\n', 'pkg/main.go': 'package pkg\n\nfunc Main() int { return value() }\n' }, 'pkg/value.go'],
      ['a Ruby file loaded by require_relative', { 'lib/value.rb': 'VALUE = 1\n', 'lib/main.rb': "require_relative 'value'\n" }, 'lib/value.rb'],
      ['a shell helper a bin sources', { 'bin/helper.sh': 'greet() { echo hi; }\n', 'bin/tool': '#!/bin/sh\nDIR=$(dirname "$0")\n. "$DIR/helper.sh"\ngreet\n' }, 'bin/helper.sh'],
      ['a config its runner loads by name', { 'vitest.config.ts': 'export default {};\n' }, 'vitest.config.ts'],
      ['a Python startup file', { 'sitecustomize.py': 'import builtins\nbuiltins.FEATURE = True\n' }, 'sitecustomize.py'],
      ['a setup file a nested config names relative to itself', { 'packages/app/setup.ts': 'export {};\n', 'packages/app/bunfig.toml': '[test]\npreload = ["./setup.ts"]\n' }, 'packages/app/setup.ts'],
    ])('deleting %s still owes a lane, as on main', (_what, files, deleted) => {
      const repo = fixture({ baseFiles: files });
      commit(repo, { [deleted]: null });
      const r = lanes(repo);
      expect(r.check.code).toBe('PREGATE_NO_LANE');
      expect(r.removed).toEqual([]);
      const explain = runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', '--stage', 'tests', '--explain']);
      expect(explain.out + explain.err).toContain(`${deleted}: ${NOT_A_TEST}`);
    });

    test('deleting a Go test whose package may share its helpers fails closed', () => {
      const repo = fixture({ baseFiles: { 'go.mod': GO_MOD, 'pkg/a.go': 'package pkg\n', 'pkg/a_test.go': 'package pkg\n\nfunc helper() {}\n', 'pkg/b_test.go': 'package pkg\n' } });
      commit(repo, { 'pkg/a_test.go': null });
      const r = lanes(repo);
      expect(r.check.code).toBe('PREGATE_NO_LANE');
      expect(r.removed).toEqual([]);
      const explain = runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', '--stage', 'tests', '--explain']);
      expect(explain.out + explain.err).toContain('pkg/a_test.go: removed, but a Go or Ruby test may define helpers');
    });

    test('a renamed source\'s old name still owes a lane, as on main', () => {
      const repo = fixture();
      move(repo, 'lib/util.js', 'lib/util2.js', ['test/util.test.js', t => t.replace('../lib/util.js', '../lib/util2.js')]);
      const r = lanes(repo);
      expect(r.check.code).toBe('PREGATE_NO_LANE');
      expect(r.check.detail).toContain('lib/util.js');
      expect(r.removed).toEqual([]);
    });

    const CURATION = "exports.SKIP = ['test/util.test.js'];\n";
    const CURATION_TEST = "const test = require('node:test');\nconst assert = require('node:assert');\nconst fs = require('node:fs');\nconst path = require('node:path');\nconst { SKIP } = require('../scripts/curation.js');\ntest('every entry names a real test', () => assert.deepStrictEqual(SKIP.filter(f => !fs.existsSync(path.join(__dirname, '..', f))), []));\n";
    test.each([
      ['deleted test', (repo: FixtureRepo) => commit(repo, { 'test/util.test.js': null })],
      ['test renamed to another test', (repo: FixtureRepo) => move(repo, 'test/util.test.js', 'test/util2.test.js')],
    ])('a %s that a tested curation list still names runs that list\'s test, which fails loudly', (_how, change) => {
      const repo = fixture({ baseFiles: { 'scripts/curation.js': CURATION, 'test/curation.test.js': CURATION_TEST } });
      change(repo);
      const r = lanes(repo);
      expect(r.ran).toContain('test/curation.test.js');
      expect(r.check.status).toBe('fail');
      expect(r.removed[0]).toContain('files naming it run: test/curation.test.js');
    });

    const RETRY_TEST = "const test = require('node:test');\nconst assert = require('node:assert');\ntest('retry', () => assert.ok(true));\n";
    const withDeps = (deps: Record<string, string[]>) => ({ ...BASE_PREGATE, dependencies: { ...BASE_PREGATE.dependencies, ...deps } });
    // Value: protects=a removed test that already maps to another test (a dependencies entry or a remaining test that names its path) still
    //   runs the tests of the files that name it, so a stale curation entry fails loudly instead of passing; fails_when=the mapped-test early
    //   return skips the files-naming-it check again (#3536: pregate exited 0 running only the mapped test); why_new=#3534 covered only
    //   unmapped removals; seam=none; no_claim=Markdown namers (excluded as before)
    test.each([
      ['deleted test mapped by a dependencies entry', { 'test/util.test.js': ['test/retry.test.js'] }, {}, (repo: FixtureRepo) => commit(repo, { 'test/util.test.js': null })],
      ['deleted test named by a remaining test', {}, { 'test/retry.test.js': RETRY_TEST + "const OLD = 'test/util.test.js';\n" }, (repo: FixtureRepo) => commit(repo, { 'test/util.test.js': null })],
      ['test renamed to a test whose old name a dependencies entry maps', { 'test/util.test.js': ['test/retry.test.js'] }, {}, (repo: FixtureRepo) => move(repo, 'test/util.test.js', 'test/util2.test.js')],
    ])('a %s still runs the tests of the files that name it (#3536)', (_how, deps, files, change) => {
      const repo = fixture({ pregate: withDeps(deps), baseFiles: { 'scripts/curation.js': CURATION, 'test/curation.test.js': CURATION_TEST, 'test/retry.test.js': RETRY_TEST, ...files } });
      change(repo);
      const r = lanes(repo);
      expect(r.ran).toContain('test/curation.test.js');
      expect(r.ran).toContain('test/retry.test.js');
      expect(r.check.status).toBe('fail');
    });

    test('a mapped removed test that an untested file still names fails closed; its dependencies key alone is not a namer (#3536)', () => {
      const repo = fixture({ pregate: withDeps({ 'test/util.test.js': ['test/retry.test.js'] }), baseFiles: { 'test/retry.test.js': RETRY_TEST, 'ci/skip-list.txt': 'test/util.test.js\n' } });
      commit(repo, { 'test/util.test.js': null });
      const r = lanes(repo);
      expect(r.check.code).toBe('PREGATE_NO_LANE');
      expect(r.check.detail).toContain('test/util.test.js');
      const control = fixture({ pregate: withDeps({ 'test/util.test.js': ['test/retry.test.js'] }), baseFiles: { 'test/retry.test.js': RETRY_TEST } });
      commit(control, { 'test/util.test.js': null });
      const c = lanes(control);
      expect(c.check.status).toBe('pass');
      expect(c.ran).toContain('test/retry.test.js');
    });

    // Value: protects=.gstack/pregate.json still counts as naming a removed test it lists as the only test of a dependencies entry, while a
    //   listed test beside a surviving one, or a list naming another directory's same-named test, does not refuse the deletion;
    //   fails_when=the dependencies map is dropped wholesale from the namer check, or any same-basename path counts as a mention;
    //   why_new=only the key-only case was covered; seam=none; no_claim=other policy keys
    test.each([
      ['the only listed test of a dependencies entry', { 'scripts/build.js': ['test/util.test.js'] }, {}, 'fail', 'test/util.test.js'],
      ['a listed test beside one that still exists', { 'scripts/build.js': ['test/util.test.js', 'test/retry.test.js'] }, {}, 'pass', 'test/util.test.js'],
      ['a same-named test in another directory', {}, { 'ci/skip-list.txt': 'packages/b/util.test.js\n' }, 'pass', 'test/util.test.js'],
      ['the only listed test of an entry, under another directory', { 'scripts/build.js': ['packages/b/util.test.js'] }, {}, 'pass', 'test/util.test.js'],
      ['its own path in a directory with a space', {}, { 'ci/skip-list.txt': 'test/e2e suite/util.test.js\n' }, 'fail', 'test/e2e suite/util.test.js'],
      ['its own path in a $-named directory', {}, { 'ci/skip-list.txt': 'test/$id/util.test.js\n' }, 'fail', 'test/$id/util.test.js'],
    ] as [string, Record<string, string[]>, Record<string, string>, string, string][])('a mapped removed test named as %s', (_how, deps, files, status, gone) => {
      const repo = fixture({ pregate: withDeps({ [gone]: ['test/retry.test.js'], ...deps }), baseFiles: { 'test/retry.test.js': RETRY_TEST, [gone]: RETRY_TEST, ...files } });
      commit(repo, { [gone]: null });
      const r = lanes(repo);
      expect(r.check.status).toBe(status);
      if (status === 'fail') expect(r.check.code).toBe('PREGATE_NO_LANE');
      else expect(r.ran).toContain('test/retry.test.js');
    });

    test.each([
      ['an extensionless path in package.json', 'test/util.test.js', { 'package.json': '{ "name": "fixture", "scripts": { "smoke": "node --test test/util.test" } }\n' }],
      ['a dotted module name in a Makefile', 'tests/test_alpha.py', { 'tests/__init__.py': '', 'tests/test_alpha.py': 'import unittest\nclass T(unittest.TestCase):\n    def test_a(self):\n        pass\n', 'Makefile': 'smoke:\n\tpython3 -m unittest tests.test_alpha\n' }],
      ['a dotted module name untested code imports at run time', 'app/test_handlers.py', { 'app/__init__.py': '', 'app/test_handlers.py': 'X = 1\n', 'app/registry.py': 'import importlib\nH = importlib.import_module("app.test_handlers")\n' }],
      ['a JSON-escaped tab before the name', 'alpha.test.js', { 'alpha.test.js': "const test = require('node:test');\ntest('a', () => {});\n", 'package.json': '{ "name": "fixture", "scripts": { "smoke": "node --test\\talpha.test.js" } }\n' }],
      ['a URL-encoded path', 'test/alpha.test.js', { 'test/alpha.test.js': "const test = require('node:test');\ntest('a', () => {});\n", 'ci/links.txt': 'https://example.test/run?file=test%2Falpha.test.js\n' }],
    ])('a removed test named only by %s that no test covers fails closed', (_how, removed, files) => {
      const repo = fixture({ baseFiles: files });
      commit(repo, { [removed]: null });
      const r = lanes(repo);
      expect(r.check.code).toBe('PREGATE_NO_LANE');
      expect(r.removed).toEqual([]);
      const explain = runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', '--stage', 'tests', '--explain']);
      expect(explain.out + explain.err).toContain(`${removed}: removed, but still named by`);
    });

    test('a removed test a file no test covers still names fails closed', () => {
      const repo = fixture({ baseFiles: { 'scripts/skip-list.txt': 'test/util.test.js\n' } });
      commit(repo, { 'test/util.test.js': null });
      const r = lanes(repo);
      expect(r.check.code).toBe('PREGATE_NO_LANE');
      expect(r.removed).toEqual([]);
      const explain = runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', '--stage', 'tests', '--explain']);
      expect(explain.out + explain.err).toContain('test/util.test.js: removed, but still named by scripts/skip-list.txt, which no test covers');
    });

    function linkOnMain(repo: FixtureRepo, links: Record<string, string>) {
      repo.git('checkout', '-q', 'main');
      for (const [link, target] of Object.entries(links)) {
        fs.mkdirSync(path.dirname(path.join(repo.work, link)), { recursive: true });
        fs.symlinkSync(target, path.join(repo.work, link));
      }
      repo.git('add', '-A');
      repo.git('commit', '-q', '-m', 'links');
      repo.git('push', '-q', 'origin', 'main');
      repo.git('checkout', '-q', '-B', 'feature', 'main');
    }

    test.each([
      ['beside it', 'test/current.test.js', 'util.test.js'],
      ['in another directory', 'smoke/current.test.js', '../test/util.test.js'],
      ['through a path that leaves and re-enters its directory', 'test/sub/latest.test.js', '../../test/./util.test.js'],
      ['by an absolute path inside the repository', 'test/abs.test.js', '<root>/test/util.test.js'],
    ])('a removed test a tracked symlink %s still points at fails closed (#3538)', (_where, link, target) => {
      const repo = fixture();
      linkOnMain(repo, { [link]: target.replace('<root>', fs.realpathSync(repo.work)) });
      commit(repo, { 'test/util.test.js': null });
      const r = lanes(repo);
      expect(r.check.code).toBe('PREGATE_NO_LANE');
      expect(r.removed).toEqual([]);
      const explain = runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', '--stage', 'tests', '--explain']);
      expect(explain.out + explain.err).toContain(`test/util.test.js: removed, but a symlink still points at it: ${link}`);
    });

    test('a removed test a symlink reaches through a linked directory, or an untracked symlink points at, fails closed (#3538)', () => {
      const repo = fixture();
      linkOnMain(repo, { 'alias': 'test', 'smoke/current.test.js': '../alias/util.test.js' });
      commit(repo, { 'test/util.test.js': null });
      fs.symlinkSync('../test/util.test.js', path.join(repo.work, 'smoke/new.test.js'));
      const r = lanes(repo);
      expect(r.check.code).toBe('PREGATE_NO_LANE');
      expect(r.removed).toEqual([]);
      const explain = runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', '--stage', 'tests', '--explain']);
      expect(explain.out + explain.err).toContain('test/util.test.js: removed, but a symlink still points at it: smoke/current.test.js smoke/new.test.js');
    });

    test('a removed test a dependencies entry maps to a surviving test still fails closed while a symlink points at it (#3538)', () => {
      const repo = fixture({ pregate: { ...BASE_PREGATE, dependencies: { ...BASE_PREGATE.dependencies, 'test/util.test.js': ['test/retry.test.js'] } } });
      linkOnMain(repo, { 'test/current.test.js': 'util.test.js' });
      commit(repo, { 'test/util.test.js': null });
      const r = lanes(repo);
      expect(r.check.code).toBe('PREGATE_NO_LANE');
      expect(r.check.detail).toContain('test/util.test.js');
    });

    test('a symlink to another test, one removed with its target, one repointed before staging, or an absolute one outside the repo does not refuse (#3538)', () => {
      const repo = fixture({ baseFiles: { 'test/util-v2.test.js': UTIL_V2 } });
      linkOnMain(repo, { 'test/other.test.js': 'util-v2.test.js', 'test/current.test.js': 'util.test.js', 'test/moved.test.js': 'util.test.js', 'abs.test.js': '/test/util.test.js' });
      commit(repo, { 'test/util.test.js': null, 'test/current.test.js': null });
      fs.rmSync(path.join(repo.work, 'test/moved.test.js'));
      fs.symlinkSync('util-v2.test.js', path.join(repo.work, 'test/moved.test.js'));
      const explain = runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', '--stage', 'tests', '--explain']);
      expect(explain.out + explain.err).not.toContain('still points at it');
      expect(lanes(repo).removed.some(l => l.startsWith('removed (no lane owed): test/util.test.js'))).toBe(true);
    });

    const linkCheckFor = (docPath: string) => `const test = require('node:test');\nconst assert = require('node:assert');\nconst fs = require('node:fs');\nconst path = require('node:path');\nconst doc = path.join(__dirname, '..', ${JSON.stringify(docPath)});\ntest('every doc link resolves', () => {\n  const text = fs.readFileSync(doc, 'utf8');\n  const targets = [...text.matchAll(/\\]\\(\\s*([^)#?\\s]+)[^)]*\\)|^\\[[^\\]]+\\]:[ \\t]*(?:\\r?\\n[ \\t]*)?([^\\s#?]+)|href\\s*=\\s*(?:["']([^"'#?]+)[^"']*["']|([^\\s>#?"']+))/gm)].map(m => (m[1] ?? m[2] ?? m[3] ?? m[4]).replace(/:\\d+(?:-\\d+)?$/, ''));\n  const broken = targets.filter(t => !/^(?:https?:|\\/\\/)/.test(t) && !fs.existsSync(t.startsWith('/') ? path.join(__dirname, '..', decodeURIComponent(t)) : path.join(path.dirname(doc), decodeURIComponent(t))));\n  assert.deepStrictEqual(broken, []);\n});\n`;
    // Value: protects=a removed test a doc still links to runs the test that checks that doc's links, so the dead link fails
    //   loudly instead of the removal passing with nothing run (#3538); fails_when=Markdown links stay invisible to the namer scan;
    //   seam=markdownLinkers + namerCoverage
    test.each([
      ['an inline relative link', 'docs/guide.md', '[alpha](../test/util.test.js)'],
      ['a multiline inline link with source line', 'docs/guide.md', '[alpha](\n  ../test/util.test.js:12-20\n  "Util tests"\n)'],
      ['a reference definition', 'docs/guide.md', 'See [alpha].\n\n[alpha]: ../test/util.test.js'],
      ['a root-relative link with an anchor', 'docs/guide.md', '[alpha](/test/util.test.js#L3)'],
      ['a partially percent-encoded stem link', 'docs/guide.md', '[alpha](../test/util%2etest.js)'],
      ['an HTML entity-encoded stem href', 'docs/guide.md', '<a href="../test/&#117;til.test.js">alpha</a>'],
      ['a case-insensitive .MD doc link', 'docs/GUIDE.MD', '[alpha](../test/util.test.js)'],
      ['an unquoted or multiline HTML href in an MDX doc', 'docs/guide.mdx', '<a\n  href =\n  ../test/util.test.js>alpha</a>'],
    ])('a removed test a tested doc reaches by %s runs the doc\'s link check, which fails loudly (#3538)', (_how, docPath, link) => {
      const repo = fixture({ baseFiles: { [docPath]: `# Guide\n\n${link}\n`, 'test/links.test.js': linkCheckFor(docPath) } });
      commit(repo, { 'test/util.test.js': null });
      const r = lanes(repo);
      expect(r.ran).toContain('test/links.test.js');
      expect(r.check.status).toBe('fail');
      expect(r.removed[0]).toContain('files naming it run: test/links.test.js');
    });

    test('a renamed or mapped removed test a tested doc still links to runs the doc\'s link check (#3538)', () => {
      const renamed = fixture({ baseFiles: { 'docs/guide.md': '[alpha](../test/util.test.js)\n', 'test/links.test.js': linkCheckFor('docs/guide.md') } });
      move(renamed, 'test/util.test.js', 'test/util2.test.js');
      const rr = lanes(renamed);
      expect(rr.ran).toContain('test/links.test.js');
      expect(rr.check.status).toBe('fail');
      expect(rr.removed[0]).toContain('old name of test/util2.test.js; files naming it run: test/links.test.js');

      const mapped = fixture({
        pregate: withDeps({ 'test/util.test.js': ['test/retry.test.js'] }),
        baseFiles: { 'test/retry.test.js': RETRY_TEST, 'docs/guide.md': '[alpha](../test/util.test.js)\n', 'test/links.test.js': linkCheckFor('docs/guide.md') },
      });
      commit(mapped, { 'test/util.test.js': null });
      const mr = lanes(mapped);
      expect(mr.ran).toContain('test/retry.test.js');
      expect(mr.ran).toContain('test/links.test.js');
      expect(mr.check.status).toBe('fail');
    });

    // Value: protects=a bare mention, external URL, different directory, path traversal escaping repo root, or link from a doc no
    //   test reads neither runs nor refuses anything, so CHANGELOG-style mentions do not pull in unrelated suites (#3538);
    //   fails_when=any Markdown mention counts as a namer or a linking doc without tests refuses; seam=markdownLinkers
    test('a bare mention, external URL, repo-escaping traversal, or unchecked linking doc neither selects tests nor refuses (#3538)', () => {
      const safeGuide = [
        '# Guide',
        '',
        'Run `test/util.test.js` or `[example](../test/util.test.js)` or see [it](https://github.com/x/y/blob/main/test/util.test.js) and [proto](//example.com/test/util.test.js).',
        '```md',
        '[fenced](../test/util.test.js)',
        '```',
        '    [indented](../test/util.test.js)',
        'Plain text mentioning href="../test/util.test.js" is not an HTML link.',
        '<!-- <a href="../test/util.test.js">commented</a> -->',
        '<script>const x = "<a href=\"../test/util.test.js\">s</a>";</script>',
        '<span data-href="../test/util.test.js">ignored attr</span>',
        'Escape attempts: [up](../../test/util.test.js) [root-up](/../test/util.test.js) [enc](/%2e%2e/test/util.test.js).',
        '',
      ].join('\n');
      const passLinkCheck = "const test = require('node:test');\nconst fs = require('node:fs');\nconst path = require('node:path');\ntest('reads guide', () => { fs.readFileSync(path.join(__dirname, '..', 'docs/guide.md'), 'utf8'); });\n";
      const repo = fixture({ baseFiles: {
        'docs/guide.md': safeGuide,
        'docs/guide.markdown': 'Mention util.test in plain prose without linking.\n',
        'test/links.test.js': passLinkCheck,
        'notes/old.md': '[alpha](../test/util.test.js)\n',
      } });
      commit(repo, { 'test/util.test.js': null });
      const r = lanes(repo);
      expect(r.check.status).toBe('pass');
      expect(r.ran).not.toContain('test/links.test.js');
      expect(r.removed).toEqual(['removed (no lane owed): test/util.test.js — coverage removed: lib/util.js has no remaining test']);
    });

    // Value: protects=Markdown link extraction stays linear-time on adversarial unclosed delimiters and rejects path traversal
    //   and scheme smuggling (#3538); fails_when=regex backtracking hangs or ../ escapes repo root;
    //   seam=extractMarkdownLinkTargets + resolveMarkdownTarget
    test('Markdown link extraction resists catastrophic backtracking and rejects path traversal (#3538)', () => {
      expect(resolveMarkdownTarget('docs/guide.md', '../test/util.test.js')).toBe('test/util.test.js');
      expect(resolveMarkdownTarget('docs/guide.md', '../test/e2e%20suite/util.test.js#L4')).toBe('test/e2e suite/util.test.js');
      expect(resolveMarkdownTarget('docs/guide.md', '/test/util.test.js?raw=1#L3')).toBe('test/util.test.js');
      expect(resolveMarkdownTarget('docs/guide.md', '../test/util.test.js:42')).toBe('test/util.test.js');
      expect(resolveMarkdownTarget('docs/guide.md', '../test/util.test.js:10-20')).toBe('test/util.test.js');
      expect(resolveMarkdownTarget('docs/guide.md', '../test/util%2etest.js')).toBe('test/util.test.js');
      expect(resolveMarkdownTarget('docs/guide.md', ':42')).toBeNull();
      expect(resolveMarkdownTarget('docs/guide.md', '../../test/util.test.js')).toBeNull();
      expect(resolveMarkdownTarget('docs/guide.md', '/../test/util.test.js')).toBeNull();
      expect(resolveMarkdownTarget('docs/guide.md', '/%2e%2e/test/util.test.js')).toBeNull();
      expect(resolveMarkdownTarget('docs/guide.md', '..%5ctest%5cutil.test.js')).toBeNull();
      expect(resolveMarkdownTarget('docs/guide.md', '../test/util.test.js%00')).toBeNull();
      expect(resolveMarkdownTarget('docs/guide.md', 'https://example.com/test/util.test.js')).toBeNull();
      expect(resolveMarkdownTarget('docs/guide.md', '//example.com/test/util.test.js')).toBeNull();
      expect(resolveMarkdownTarget('docs/guide.md', '../test/util.test.js/')).toBeNull();

      expect(extractMarkdownLinkTargets('[a](<../test/e2e suite/util.test.js> "title") [b](../app/(auth)/login.test.ts)')).toEqual([
        '../test/e2e suite/util.test.js',
        '../app/(auth)/login.test.ts',
      ]);
      expect(extractMarkdownLinkTargets('[ref]:\n  ../test/util.test.js\n<a\n  HREF =\n  "../test/a.test.js" data-href="../test/b.test.js">x</a><a href=../test/c.test.js>c</a>')).toEqual([
        '../test/util.test.js',
        '../test/a.test.js',
        '../test/c.test.js',
      ]);
      expect(extractMarkdownLinkTargets('`[code](../test/ignored.test.js)`\n```md\n[fence](../test/ignored2.test.js)\n```\n[`util`](\n  ../test/kept.test.js\n)')).toEqual([
        '../test/kept.test.js',
      ]);
      // List-indented code fence, blockquote ref def, escaped parens, escaped backtick, list-item code spans, prose href, HTML comments
      expect(extractMarkdownLinkTargets('- ```md\n  [ignored](../test/a.test.js)\n  ```\n\n[guide](../test/util.test.js)')).toEqual([
        '../test/util.test.js',
      ]);
      expect(extractMarkdownLinkTargets('> [bq]: ../test/bq.test.js')).toEqual(['../test/bq.test.js']);
      expect(extractMarkdownLinkTargets('[login](../app/\\(auth\\)/login.test.ts)')).toEqual(['../app/(auth)/login.test.ts']);
      expect(extractMarkdownLinkTargets('Use \\` then [ok](../test/u.test.js) and `x`')).toEqual(['../test/u.test.js']);
      expect(extractMarkdownLinkTargets('- item `unclosed\n- [next](../test/n.test.js) and `y`')).toEqual(['../test/n.test.js']);
      expect(extractMarkdownLinkTargets('plain href="../test/prose.test.js"\n<!-- <a href="../test/c.test.js">c</a> -->\n<script>const a = "<a href=\"../test/s.test.js\">";</script>')).toEqual([]);
      // Unicode length-expanding character before HTML tag, HTML entities in href/Markdown, inline <script>/<style> vs <script src>
      expect(extractMarkdownLinkTargets('<div>İstanbul <a href="../test/uni.test.js">u</a></div>')).toEqual(['../test/uni.test.js']);
      expect(extractMarkdownLinkTargets('<a href="../R&amp;D/util.test.js">r</a> <a href="../test/&#117;til.test.js">d</a> [m](../test/&#x75;til.test.js)')).toEqual([
        '../R&D/util.test.js',
        '../test/util.test.js',
      ]);
      expect(extractMarkdownLinkTargets('Text <script>const x = <a href="../test/in.test.js">a</a>;</script> and <style>/* <a href="../test/st.test.js"> */</style> end')).toEqual([]);
      expect(extractMarkdownLinkTargets('Text <script src="../test/src.test.js">const x = <a href="../test/in.test.js">a</a>;</script> end')).toEqual(['../test/src.test.js']);

      const payloads = [
        ']('.repeat(4_000) + '../test/util.test.js',
        '](a '.repeat(4_000) + ')',
        '](a "'.repeat(4_000) + ')',
        '](<'.repeat(4_000) + '>)',
        'href="'.repeat(4_000) + '../test/util.test.js',
        '[' + 'a'.repeat(8_000),
        Array.from({ length: 200 }, (_, i) => '`'.repeat(i + 1) + 'a').join(''),
      ];
      const started = performance.now();
      for (const p of payloads) extractMarkdownLinkTargets(p);
      expect(performance.now() - started).toBeLessThan(3000);
      expect(extractMarkdownLinkTargets('](<broken [real](../test/util.test.js)')).toContain('../test/util.test.js');
    });

    test('a removed test reached through backslash-escaped stem punctuation or HTML-entity directory runs the doc\'s link check (#3538)', () => {
      const escapedTest = 'test/route(auth).test.js';
      const checkEsc = "const test = require('node:test');\nconst fs = require('node:fs');\nconst path = require('node:path');\ntest('reads guide', () => { fs.readFileSync(path.join(__dirname, '..', 'docs/guide.md'), 'utf8'); if (!fs.existsSync(path.join(__dirname, '..', 'test/route(auth).test.js'))) throw new Error('missing'); });\n";
      const r1 = fixture({ baseFiles: { [escapedTest]: RETRY_TEST, 'docs/guide.md': '[login](../test/route\\(auth\\).test.js)\n', 'test/links.test.js': checkEsc } });
      commit(r1, { [escapedTest]: null });
      const res1 = lanes(r1);
      expect(res1.ran).toContain('test/links.test.js');
      expect(res1.check.status).toBe('fail');

      const ampTest = 'R&D/util.test.js';
      const checkAmp = "const test = require('node:test');\nconst fs = require('node:fs');\nconst path = require('node:path');\ntest('reads guide', () => { fs.readFileSync(path.join(__dirname, '..', 'docs/guide.md'), 'utf8'); if (!fs.existsSync(path.join(__dirname, '..', 'R&D/util.test.js'))) throw new Error('missing'); });\n";
      const r2 = fixture({ baseFiles: { [ampTest]: RETRY_TEST, 'docs/guide.md': '<a href="../R&amp;D/util.test.js">r</a>\n', 'test/links.test.js': checkAmp } });
      commit(r2, { [ampTest]: null });
      const res2 = lanes(r2);
      expect(res2.ran).toContain('test/links.test.js');
      expect(res2.check.status).toBe('fail');
    });

    test('a rename into a waived path does not waive the old name: package.json renamed to Markdown fails closed', () => {
      const repo = fixture();
      move(repo, 'package.json', 'docs/package.md');
      const r = lanes(repo);
      expect(r.check.code).toBe('PREGATE_NO_LANE');
      expect(r.check.detail).toContain('package.json');
      expect(r.removed).toEqual([]);
    });

    test('a renamed source remaining untested code still imports by its old name fails closed', () => {
      const repo = fixture({ baseFiles: { 'lib/a.js': 'exports.a = 1;\n', 'lib/u.js': "exports.u = require('./a.js').a;\n", 'notes/plan.md': '# plan\n' } });
      move(repo, 'lib/a.js', 'notes/a.md');
      const r = lanes(repo);
      expect(r.check.code).toBe('PREGATE_NO_LANE');
      expect(r.check.detail).toContain('lib/a.js');
      expect(r.removed).toEqual([]);
    });

    test('a deleted file a remaining bin reads through its directory fails closed', () => {
      const repo = fixture({ baseFiles: { 'lib/plugins/a.js': 'exports.a = 1;\n', 'lib/plugins/b.js': 'exports.b = 2;\n', 'bin/load.js': "const fs = require('node:fs');\nfor (const f of fs.readdirSync('lib/plugins')) require('../lib/plugins/' + f);\n" } });
      commit(repo, { 'lib/plugins/a.js': null });
      const r = lanes(repo);
      expect(r.check.code).toBe('PREGATE_NO_LANE');
      expect(r.removed).toEqual([]);
      const explain = runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', '--stage', 'tests', '--explain']);
      expect(explain.out + explain.err).toContain(`lib/plugins/a.js: ${NOT_A_TEST}`);
    });

    test('a deleted file a tested loader reaches by a computed path fails closed', () => {
      const loader = "const path = require('node:path');\nexports.value = () => require(path.join(__dirname, 'lib', 'value.js')).value;\n";
      const loaderTest = "const test = require('node:test');\nconst { value } = require('../loader.js');\ntest('loads', () => value());\n";
      const repo = fixture({ baseFiles: { 'lib/value.js': 'exports.value = 1;\n', 'loader.js': loader, 'test/loader.test.js': loaderTest } });
      commit(repo, { 'lib/value.js': null });
      const r = lanes(repo);
      expect(r.check.code).toBe('PREGATE_NO_LANE');
      expect(r.removed).toEqual([]);
      const explain = runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', '--stage', 'tests', '--explain']);
      expect(explain.out + explain.err).toContain(`lib/value.js: ${NOT_A_TEST}`);
    });

    test('a Go test renamed into another directory is refused: its old package may still call its helpers', () => {
      const repo = fixture({ baseFiles: { 'go.mod': 'module example.com/demo\n\ngo 1.22\n', 'pkg/a.go': 'package pkg\n', 'pkg/a_test.go': 'package pkg\n\nfunc helper() {}\n', 'pkg/b_test.go': 'package pkg\n\nfunc TestB(t *testing.T) { helper() }\n', 'isolated/keep.go': 'package isolated\n' } });
      move(repo, 'pkg/a_test.go', 'isolated/a_test.go');
      const r = lanes(repo);
      expect(r.check.code).toBe('PREGATE_NO_LANE');
      expect(r.check.detail).toContain('pkg/a_test.go');
      expect(r.removed).toEqual([]);
    });

    test('a modified file whose only test was deleted still fails PREGATE_NO_LANE', () => {
      const repo = fixture();
      commit(repo, { 'test/util.test.js': null, 'lib/util.js': "exports.add = (a, b) => b + a;\n" });
      const r = lanes(repo);
      expect(r.status).toBe(1);
      expect(r.check.code).toBe('PREGATE_NO_LANE');
      expect(r.check.detail).toContain('lib/util.js');
      expect(r.check.detail).not.toContain('test/util.test.js');
      expect(r.check.detail).toContain('1 removed path(s); 1 subject(s) lost their last test');
      expect(r.removed).toEqual(['removed (no lane owed): test/util.test.js — coverage removed: lib/util.js has no remaining test']);
    });

    test('a deleted file a remaining test still imports selects that test, which fails loudly', () => {
      const repo = fixture();
      commit(repo, { 'lib/util.js': null });
      const r = lanes(repo);
      expect(r.removed).toEqual([]);
      expect(r.ran).toContain('test/util.test.js');
      expect(r.check.code).toBe('PREGATE_LANE_FAILED');
    });

    test('an explicit dependencies mapping for a deleted path still selects its mapped test', () => {
      const repo = fixture({ pregate: { ...BASE_PREGATE, dependencies: { ...BASE_PREGATE.dependencies, 'test/util.test.js': ['test/retry.test.js'] } } });
      commit(repo, { 'test/util.test.js': null });
      const r = lanes(repo);
      expect(r.check.status).toBe('pass');
      expect(r.removed).toEqual([]);
      expect(r.ran).toContain('test/retry.test.js');
    });

    test('a deleted markdown file keeps its docs/no-tests label', () => {
      const repo = fixture({ baseFiles: { 'notes/plan.md': '# plan\n' } });
      commit(repo, { 'notes/plan.md': null });
      const r = lanes(repo);
      expect(r.check.status).toBe('pass');
      expect(r.removed).toEqual([]);
      expect(r.lines).toContain('docs/no-tests (empty lane): notes/plan.md');
    });

    test('a deleted test whose merge-base text cannot be read (over 1 MiB) fails closed', () => {
      const big = "const test = require('node:test');\nrequire('../lib/util.js');\n// " + 'x'.repeat(1024 * 1024) + '\n';
      const repo = fixture({ baseFiles: { 'test/big.test.js': big } });
      commit(repo, { 'test/big.test.js': null });
      const r = lanes(repo);
      expect(r.status).toBe(1);
      expect(r.check.code).toBe('PREGATE_NO_LANE');
      expect(r.check.detail).toContain('test/big.test.js');
    });
  });
});
