/**
 * C8 `lanes` selection and the mechanical preflight checks, pinned on tokens,
 * exit codes and the pregate.json contract. Fixture repos live under
 * os.tmpdir() (test/helpers/pregate-fixture.ts). Incident replays named in
 * the plan's P0-4 section, each caught locally before any remote gate:
 *   p0-4-stale-goldens          regen: a changed input, an unchanged output
 *   p0-4-scratch-script         strays: zz-probe.sh at the repository root
 *   p0-4-heavy-old-constant     literals: a nightly-only test keeps the old number
 *   p0-4-windows-lane-unrun     lanes: a Windows-only test file changes on Linux
 *   p0-4-pipe-hidden-failure    lanes: `false | tail` under pipefail is red
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { classifyDocsOnly } from '../lib/docs-only';
import { EXIT } from '../lib/headless-artifacts';
import { changedLiterals, constantsIn, consumersOf, type LiteralWaiver } from '../lib/pregate/checks/literals';
import { commandSet } from '../lib/checks';
import { detectRunner, parseSummary, planRuns } from '../lib/pregate/checks/lanes';
import { parseAlwaysRun } from '../lib/pregate/always-run';
import { DEFAULT_CONFIG, validateConfig } from '../lib/pregate/config';
import { isDocsEmptyLane } from '../lib/pregate/docs-lane';
import { buildGraph, isTestFile, testsFor } from '../lib/pregate/import-graph';
import { CHECK_IDS } from '../lib/pregate/index';
import { ROOT_OK, STRAY_NAME } from '../lib/pregate/checks/strays';
import type { PregateContext } from '../lib/pregate/types';
import { parseWorkflow } from '../lib/pregate/workflows';
import { BASE_PREGATE, cleanup, commit, makeFixtureRepo, runBin, write, type FixtureRepo } from './helpers/pregate-fixture';

const repos: FixtureRepo[] = [];
const fixture = (opts?: Parameters<typeof makeFixtureRepo>[0]) => { const r = makeFixtureRepo(opts); repos.push(r); return r; };
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });
const pregate = (repo: FixtureRepo, args: string[]) => runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', ...args]);
const readOut = (repo: FixtureRepo) => JSON.parse(fs.readFileSync(path.join(repo.work, '.gstack/tmp/pregate.json'), 'utf8'));
const check = (repo: FixtureRepo, id: string) => readOut(repo).checks.find((c: any) => c.id === id);

describe('workflow lanes (parser over .github/workflows)', () => {
  test('platform from runs-on, planner-computed matrix kept as an expression, test files from run steps and package scripts, manual jobs flagged', () => {
    const text = `name: CI\njobs:\n  unit:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: bun test test/a.test.ts\n  win:\n    runs-on: windows-latest\n    strategy:\n      matrix: \${{ fromJSON(needs.plan.outputs.matrix) }}\n    steps:\n      - run: |\n          bun run test:win\n  record:\n    if: \${{ inputs.record }}\n    runs-on: windows-latest\n    steps:\n      - run: bun run test:win --record\n  serial:\n    runs-on: macos-latest\n    strategy:\n      max-parallel: 1\n    steps:\n      - run: npm test\n`;
    const lanes = parseWorkflow('ci.yml', text, 'linux', { 'test:win': 'bun test test/win.test.ts' });
    expect(lanes.map(l => [l.id, l.platform, l.tier, l.runsTests, l.manual])).toEqual([
      ['ci.yml/unit', 'linux', 'unit', true, false], ['ci.yml/win', 'windows', 'platform', true, false], ['ci.yml/record', 'windows', 'platform', true, true], ['ci.yml/serial', 'macos', 'platform', true, false],
    ]);
    expect(lanes[0]!.testFiles).toEqual(['test/a.test.ts']);
    expect(lanes[1]!.matrixExpression).toBe('${{ fromJSON(needs.plan.outputs.matrix) }}');
    expect(lanes[1]!.testFiles).toEqual(['test/win.test.ts']);
    expect(parseWorkflow('ci.yml', text, 'win32')[1]!.tier).toBe('unit');
    expect(parseWorkflow('ci.yml', text, 'win32')[0]!.tier).toBe('platform');
  });

  test('a verify-only shard step is not a test lane', () => {
    const lanes = parseWorkflow('w.yml', 'jobs:\n  v:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: bun run scripts/test-free-shards.ts --windows-only --ci-verify x\n');
    expect(lanes[0]!.runsTests).toBe(false);
  });
});

describe('import graph (static imports ∪ repo-path literals ∪ bin convention ∪ declarations)', () => {
  test('imports, a joined literal read, the bin/<name> convention, a declared dependency and a deleted file all map; an orphan does not', () => {
    const repo = fixture();
    commit(repo, { 'lib/gone.js': null, 'test/gone.test.js': "const test = require('node:test');\ntest('reads a path', () => { require('node:fs').existsSync('lib/gone.js'); });\n" });
    const g = buildGraph(repo.work, { declarations: BASE_PREGATE.dependencies, extraFiles: ['lib/gone.js'] });
    expect(testsFor(g, 'lib/retry.js').tests).toEqual(['test/nightly/retry-heavy.test.js', 'test/retry.test.js']);
    expect(testsFor(g, 'lib/config.json').tests).toEqual(['test/config-read.test.js']);
    expect(testsFor(g, 'bin/tool').tests).toEqual(['test/tool-cli.test.js']);
    const declared = buildGraph(repo.work, { declarations: { 'lib/orphan.js': ['test/util.test.js'] } });
    expect(testsFor(declared, 'lib/orphan.js').provenance).toEqual(['test/util.test.js ← lib/orphan.js (declared)']);
    expect(testsFor(g, 'lib/gone.js').tests).toEqual(['test/gone.test.js']);
    expect(testsFor(g, 'lib/orphan.js')).toMatchObject({ tests: [], declaredNone: false });
    expect(testsFor(g, 'docs/README.md', BASE_PREGATE.dependencies)).toMatchObject({ tests: [], declaredNone: true });
    expect(testsFor(g, 'test/util.test.js').tests).toEqual(['test/util.test.js']);
  });

  test('markdown a test reads maps through the same literal and join edges; an unreferenced markdown file does not', () => {
    const repo = fixture();
    commit(repo, {
      'prompts/system.md': '# system\n',
      'notes/scratch.md': '# scratch\n',
      'test/fixtures/sample.md': '# sample\n',
      'test/prompt-doc.test.js': "const test = require('node:test');\nconst fs = require('node:fs');\ntest('reads the prompt', () => { fs.readFileSync('prompts/system.md', 'utf8'); });\n",
      'test/fixture-doc.test.js': "const test = require('node:test');\nconst fs = require('node:fs');\nconst path = require('node:path');\ntest('reads the fixture', () => { fs.readFileSync(path.join('test', 'fixtures', 'sample.md'), 'utf8'); });\n",
    });
    const g = buildGraph(repo.work);
    expect(testsFor(g, 'prompts/system.md').tests).toEqual(['test/prompt-doc.test.js']);
    expect(testsFor(g, 'prompts/system.md').provenance[0]).toContain('(literal)');
    expect(testsFor(g, 'test/fixtures/sample.md').tests).toEqual(['test/fixture-doc.test.js']);
    expect(testsFor(g, 'test/fixtures/sample.md').provenance[0]).toContain('(literal)');
    expect(testsFor(g, 'notes/scratch.md')).toMatchObject({ tests: [], declaredNone: false });
  });

  test('#3340: an extensionless import of a .jsx, .mts or .cts file maps to that file', () => {
    const repo = fixture();
    commit(repo, {
      'src/components/Foo.jsx': 'export default function Foo() { return null; }\n',
      'src/lib/m.mts': 'export const m = 1;\n',
      'src/lib/c.cts': 'export const c = 1;\n',
      'test/foo.test.jsx': "import Foo from '../src/components/Foo';\nimport { m } from '../src/lib/m';\nimport { c } from '../src/lib/c';\n",
    });
    const g = buildGraph(repo.work);
    for (const f of ['src/components/Foo.jsx', 'src/lib/m.mts', 'src/lib/c.cts']) {
      expect(testsFor(g, f).tests).toEqual(['test/foo.test.jsx']);
      expect(testsFor(g, f).provenance[0]).toContain('(import)');
    }
  });

  test('#3340: a directory import resolves to its index.jsx, index.tsx or index.mjs, not only the dir/** fallback', () => {
    const repo = fixture();
    commit(repo, {
      'src/Bar/index.jsx': 'export default 1;\n',
      'src/Bar/other.js': 'export default 2;\n',
      'src/Baz/index.tsx': 'export default 1;\n',
      'src/Baz/other.js': 'export default 2;\n',
      'src/Qux/index.mjs': 'export default 1;\n',
      'src/Qux/other.js': 'export default 2;\n',
      'test/dirs.test.js': "import Bar from '../src/Bar';\nimport Baz from '../src/Baz';\nimport Qux from '../src/Qux';\n",
    });
    const g = buildGraph(repo.work);
    for (const f of ['src/Bar/index.jsx', 'src/Baz/index.tsx', 'src/Qux/index.mjs']) {
      expect(testsFor(g, f).tests).toEqual(['test/dirs.test.js']);
      expect(testsFor(g, f).provenance[0]).not.toContain('/**');
    }
    for (const f of ['src/Bar/other.js', 'src/Baz/other.js', 'src/Qux/other.js']) expect(testsFor(g, f).tests).toEqual([]);
  });

  test('#3340: an import through a jsconfig paths alias reaches a .jsx file; an existing .js sibling still wins', () => {
    const repo = fixture();
    commit(repo, {
      'jsconfig.json': '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }\n',
      'src/ui/Button.jsx': 'export default function Button() { return null; }\n',
      'src/ui/Card.js': 'export default 1;\n',
      'src/ui/Card.jsx': 'export default 2;\n',
      'test/ui.test.jsx': "import Button from '@/ui/Button';\nimport Card from '@/ui/Card';\n",
    });
    const g = buildGraph(repo.work);
    expect(testsFor(g, 'src/ui/Button.jsx').tests).toEqual(['test/ui.test.jsx']);
    expect(testsFor(g, 'src/ui/Card.js').tests).toEqual(['test/ui.test.jsx']);
    expect(testsFor(g, 'src/ui/Card.jsx').tests).toEqual([]);
  });

  test('python: absolute, from-import submodule, relative and parenthesised imports and mock.patch targets map; stdlib, comments and docstrings do not', () => {
    const repo = fixture();
    commit(repo, {
      'pkg/__init__.py': '',
      'pkg/core.py': 'import os\nfrom pkg.util import helper\n',
      'pkg/util.py': 'def helper():\n    return 1\n',
      'pkg/multi.py': 'X = 1\n',
      'pkg/patched.py': 'class Thing:\n    def run(self):\n        return 1\n',
      'pkg/ghost.py': 'G = 1\n',
      'pkg/sub/__init__.py': '',
      'pkg/sub/sibling.py': 'S = 1\n',
      'pkg/sub/leaf.py': 'from .. import core\nfrom . import sibling\n',
      'tests/test_core.py': 'import pkg.core as core\n',
      'tests/test_leaf.py': 'from pkg.sub import leaf\n',
      'tests/test_multi.py': 'from pkg import (\n    multi,  # the module\n    util,\n)\nimport json, os.path\n',
      'tests/test_patch.py': "from unittest import mock\n\n@mock.patch('pkg.patched.Thing.run')\ndef test_run(run):\n    pass\n",
      'tests/test_ghost.py': '"""\nimport pkg.ghost\n"""\n# from pkg import ghost\nX = "from pkg import ghost"\n',
    });
    const g = buildGraph(repo.work);
    expect(testsFor(g, 'pkg/core.py').tests).toEqual(['tests/test_core.py', 'tests/test_leaf.py']);
    expect(testsFor(g, 'pkg/util.py').tests).toEqual(['tests/test_core.py', 'tests/test_leaf.py', 'tests/test_multi.py']);
    expect(testsFor(g, 'pkg/sub/sibling.py').tests).toEqual(['tests/test_leaf.py']);
    expect(testsFor(g, 'pkg/multi.py').tests).toEqual(['tests/test_multi.py']);
    expect(testsFor(g, 'pkg/patched.py').provenance).toEqual(['tests/test_patch.py ← pkg/patched.py (literal)']);
    expect(testsFor(g, 'pkg/sub/__init__.py').tests).toEqual(['tests/test_leaf.py']);
    expect(testsFor(g, 'pkg/__init__.py').tests).toEqual(['tests/test_core.py', 'tests/test_leaf.py', 'tests/test_multi.py', 'tests/test_patch.py']);
    expect(testsFor(g, 'pkg/ghost.py').tests).toEqual([]);
    expect([...g.reverse.keys()].filter(k => k.endsWith('.py')).sort()).toEqual([
      'pkg/__init__.py', 'pkg/core.py', 'pkg/multi.py', 'pkg/patched.py', 'pkg/sub/__init__.py', 'pkg/sub/leaf.py', 'pkg/sub/sibling.py', 'pkg/util.py',
    ]);
  });

  test('python: a package and a same-named module both map, statements after ; and : map, escaped triple quotes and deep modules map, a path literal does not hide its patch target, and adversarial input stays linear', () => {
    const repo = fixture();
    commit(repo, {
      'app.py': 'A = 1\n',
      'app/__init__.py': '',
      'pkg/__init__.py': '',
      'pkg/core.py': 'C = 1\n',
      'pkg/patched.py': 'class Thing:\n    pass\n',
      'pkg.patched.Thing.run': 'a file whose name is also a patch target\n',
      'tests/test_app.py': 'import app\n',
      'tests/test_semicolon.py': 'import os; import pkg.core\n',
      'tests/test_inline.py': 'def test_core():\n    if True: from pkg.core import C\n',
      'tests/test_patch.py': "from unittest import mock\n\n@mock.patch('pkg.patched.Thing.run')\ndef test_run(run):\n    pass\n",
      'tests/test_adversarial.py': `from ${'.'.repeat(100_000)}x\nfrom ${' '.repeat(100_000)}x\nX = '${Array.from({ length: 20_000 }, () => 'pkg').join('.')}'\n${'\\"""'.repeat(20_000)}\n`,
      'tests/test_escaped.py': 'DOC = """text \\"""\nstill doc"""\nimport pkg.core\nTAIL = """x"""\n',
      [`${Array.from({ length: 33 }, (_, i) => `d${i}`).join('/')}/leaf.py`]: 'L = 1\n',
      'tests/test_deep.py': `import ${Array.from({ length: 33 }, (_, i) => `d${i}`).join('.')}.leaf\n`,
    });
    const g = buildGraph(repo.work);
    expect(testsFor(g, 'app/__init__.py').tests).toEqual(['tests/test_app.py']);
    expect(testsFor(g, 'app.py').tests).toEqual(['tests/test_app.py']);
    expect(testsFor(g, 'pkg/core.py').tests).toEqual(['tests/test_escaped.py', 'tests/test_inline.py', 'tests/test_semicolon.py']);
    expect(testsFor(g, `${Array.from({ length: 33 }, (_, i) => `d${i}`).join('/')}/leaf.py`).tests).toEqual(['tests/test_deep.py']);
    expect(testsFor(g, 'pkg/patched.py').tests).toEqual(['tests/test_patch.py']);
    expect(testsFor(g, 'pkg.patched.Thing.run').tests).toEqual(['tests/test_patch.py']);
    expect(testsFor(g, 'pkg/__init__.py').tests).toEqual(['tests/test_adversarial.py', 'tests/test_escaped.py', 'tests/test_inline.py', 'tests/test_patch.py', 'tests/test_semicolon.py']);
  });

  // Value: protects=a changed module in a src-layout Python project selects the tests that import or patch it; fails_when=it stops with
  //   "has no test lane" (#6034), or a test of one service selects for another service's same-named package; why_new=dotted names resolved from
  //   the repository root only; seam=fixture repo; no_claim=import roots configured under any other name (pythonpath, package_dir)
  test('python: an import or a mock.patch target maps to a package under src/, at the root or in a subproject (#6034)', () => {
    const repo = fixture();
    commit(repo, {
      'src/mypkg/__init__.py': '',
      'src/mypkg/calc.py': 'from .ops import plus\n',
      'src/mypkg/ops.py': 'def plus(a, b):\n    return a + b\n',
      'src/mypkg/patched.py': 'def run():\n    return 1\n',
      'src/mypkg/unused.py': 'U = 1\n',
      'src/single.py': 'S = 1\n',
      'tests/test_calc.py': 'from mypkg.calc import plus\nimport single\n',
      'tests/test_patch.py': "from unittest.mock import patch\n\ndef test_run():\n    with patch('mypkg.patched.run'):\n        pass\n",
      'backend/src/app/__init__.py': '',
      'backend/src/app/main.py': 'B = 1\n',
      'backend/tests/test_main.py': 'from app.main import B\n',
      'worker/src/app/main.py': 'W = 1\n',
      'worker/tests/test_main.py': 'from app.main import W\n',
      'e2e/test_both.py': 'import app.main\n',
      'app/main.py': 'ROOT = 1\n',
      'worker/src/jobs/run.py': 'J = 1\n',
      'e2e/test_jobs.py': 'from jobs import run\n',
    });
    const g = buildGraph(repo.work);
    expect(testsFor(g, 'src/mypkg/calc.py').tests).toEqual(['tests/test_calc.py']);
    expect(testsFor(g, 'src/mypkg/ops.py').tests).toEqual(['tests/test_calc.py']);
    expect(testsFor(g, 'src/single.py').tests).toEqual(['tests/test_calc.py']);
    expect(testsFor(g, 'src/mypkg/patched.py').tests).toEqual(['tests/test_patch.py']);
    expect(testsFor(g, 'src/mypkg/__init__.py').tests).toEqual(['tests/test_calc.py', 'tests/test_patch.py']);
    expect(testsFor(g, 'src/mypkg/unused.py').tests).toEqual([]);
    expect(testsFor(g, 'backend/src/app/main.py').tests).toEqual(['backend/tests/test_main.py']);
    expect(testsFor(g, 'backend/src/app/__init__.py').tests).toEqual(['backend/tests/test_main.py']);
    expect(testsFor(g, 'worker/src/app/main.py').tests).toEqual(['worker/tests/test_main.py']);
    expect(testsFor(g, 'app/main.py').tests).toContain('e2e/test_both.py');
    expect(testsFor(g, 'worker/src/jobs/run.py').tests).toEqual(['e2e/test_jobs.py']);
  });
});

describe('literals (pure)', () => {
  test('exported constants with literal values are extracted; a changed one pairs old and new; functions are ignored', () => {
    expect([...constantsIn("export const MAX = 3;\nexport const NAME = 'x';\nexports.LIMIT = 10;\nexport const fn = () => 1;\nTIMEOUT_MS = 5000\n").entries()]).toEqual([['MAX', '3'], ['NAME', "'x'"], ['LIMIT', '10'], ['TIMEOUT_MS', '5000']]);
    expect(changedLiterals('f.ts', 'export const MAX = 3;\nconst x = { timeout: 5000 };', 'export const MAX = 4;\nconst x = { timeout: 9000 };')).toEqual([
      { name: 'MAX', old: '3', new: '4', file: 'f.ts' }, { name: 'timeout', old: '5000', new: '9000', file: 'f.ts' },
    ]);
  });

  test('GST-1211: a key inside a newly added object literal is not a changed literal; an edited call-site value and an exported constant still are', () => {
    const before = 'export const MAX = 3;\nconst page = { limit: 10 };\n';
    expect(changedLiterals('f.ts', before, `${before}const query = { selection: { order: 'asc', limit: 300 } };\n`)).toEqual([]);
    expect(changedLiterals('f.ts', before, 'export const MAX = 3;\nconst page = { limit: 20 };\n')).toEqual([{ name: 'limit', old: '10', new: '20', file: 'f.ts' }]);
    expect(changedLiterals('f.ts', before, 'export const MAX = 4;\nconst page = { limit: 10 };\nconst query = { limit: 300 };\n')).toEqual([{ name: 'MAX', old: '3', new: '4', file: 'f.ts' }]);
    expect(changedLiterals('f.ts', 'const retired = { limit: 10 };\nconst page = { limit: 20 };\n', 'const page = { limit: 30 };\n')).toEqual([
      { name: 'limit', old: '10', new: '30', file: 'f.ts' }, { name: 'limit', old: '20', new: '30', file: 'f.ts' },
    ]);
  });
  // Value: protects=a sibling file that shares the module's stem (`postgres-unit-arms.txt` beside `postgres-unit-arms.ts`) is not the
  //   module, so a test that only names it is not a consumer, while an extensionless import, a JS/TS import extension, the module's own
  //   file name and a path ending at the stem (then a quote, space, bracket, sentence end or `.d.ts`) still are, and neither `<file>.snap` nor a JS twin of a
  //   shell module is; fails_when=`/<stem>` again accepts any following `.<word>`, the file name accepts a further extension,
  //   a non-JS module takes JS/TS extensions, or stops accepting a following space, bracket or sentence end
  //   (GST-820: 17 false files in gbrain #8372 on ARM_SHARDS 12 -> 18); why_new=no test had a same-stem sibling; seam=none;
  //   no_claim=name-gated hits (a file naming ARM_SHARDS still counts any 12); the two-digit run pins which module matches still count (#4312)
  test('consumersOf: a sibling file sharing the module stem is not the module; real imports of it still are (GST-820)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-literals-stem-'));
    const nl = String.fromCharCode(10);
    const armsFiles = (v: string): Record<string, string> => ({
      'test/a.test.ts': ['// listed in test/postgres-unit-arms.txt', `expect(n).toBe(${v});`, ''].join(nl),
      'test/json.test.ts': ["const arms = read('fixtures/postgres-unit-arms.json');", `expect(arms.length).toBe(${v});`, ''].join(nl),
      'test/longer.test.ts': ["run('scripts/postgres-unit-arms-v2.ts');", `expect(n).toBe(${v});`, ''].join(nl),
      'test/import.test.ts': ["import { shards } from '../scripts/postgres-unit-arms';", `expect(shards()).toBe(${v});`, ''].join(nl),
      'test/import-js.test.ts': ["import { shards } from '../scripts/postgres-unit-arms.js';", `expect(shards()).toBe(${v});`, ''].join(nl),
      'test/own.test.ts': ["const out = run('scripts/postgres-unit-arms.ts');", `expect(out).toBe(${v});`, ''].join(nl),
      'test/line-end.test.ts': ['// covers scripts/postgres-unit-arms', `expect(n).toBe(${v});`, ''].join(nl),
      'test/prose.test.ts': ['// covers scripts/postgres-unit-arms and more', `expect(n).toBe(${v});`, ''].join(nl),
      'test/paren.test.ts': ['// (scripts/postgres-unit-arms)', `expect(n).toBe(${v});`, ''].join(nl),
      'test/sentence.test.ts': ['// see scripts/postgres-unit-arms.', `expect(n).toBe(${v});`, ''].join(nl),
      'test/dts.test.ts': ["import type { Arms } from '../scripts/postgres-unit-arms.d.ts';", `expect(n).toBe(${v});`, ''].join(nl),
      'test/sibling-test.test.ts': ["run('scripts/postgres-unit-arms.test.ts');", `expect(n).toBe(${v});`, ''].join(nl),
      'test/snap.test.ts': ["read('scripts/__snapshots__/postgres-unit-arms.ts.snap');", `expect(n).toBe(${v});`, ''].join(nl),
      'test/sh-twin.test.ts': ["import { arms } from '../lib/arms-tool.ts';", `expect(n).toBe(${v});`, ''].join(nl),
      'test/sh-own.test.ts': ["run('scripts/arms-tool.sh');", `expect(n).toBe(${v});`, ''].join(nl),
       });
    const files = armsFiles('120');
    for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); }
    expect(consumersOf(root, Object.keys(files), { name: 'ARM_SHARDS', old: '120', new: '180', file: 'scripts/postgres-unit-arms.ts' })).toEqual([
      'test/import.test.ts:2', 'test/import-js.test.ts:2', 'test/own.test.ts:2', 'test/line-end.test.ts:2',
      'test/prose.test.ts:2', 'test/paren.test.ts:2', 'test/sentence.test.ts:2', 'test/dts.test.ts:2',
    ]);
    expect(consumersOf(root, ['test/sh-twin.test.ts', 'test/sh-own.test.ts'], { name: 'ARMS', old: '120', new: '180', file: 'scripts/arms-tool.sh' })).toEqual(['test/sh-own.test.ts:2']);
    // The incident's own two-digit change: a test that imports the module, or keeps what running it returned, and asserts 12 is still
    // a consumer; a comment naming the module, a type-only import, or a script run with no binding beside an unrelated 12 is not (#4312).
    for (const [rel, text] of Object.entries(armsFiles('12'))) fs.writeFileSync(path.join(root, rel), text);
    expect(consumersOf(root, Object.keys(files), { name: 'ARM_SHARDS', old: '12', new: '18', file: 'scripts/postgres-unit-arms.ts' })).toEqual([
      'test/import.test.ts:2', 'test/import-js.test.ts:2', 'test/own.test.ts:2',
    ]);
    expect(consumersOf(root, ['test/sh-twin.test.ts', 'test/sh-own.test.ts'], { name: 'ARMS', old: '12', new: '18', file: 'scripts/arms-tool.sh' })).toEqual([]);
    fs.rmSync(root, { recursive: true, force: true });
  });
  // Value: protects=a one- or two-digit old value found only through the module counts in a statement that uses a binding the file
  //   takes from it (an import, multi-line, namespace or require, a local declared from one, a hook assignment, a declaration whose
  //   module path sits on a continuation line), never beside a comment naming the module or after a type-only import, and a negative
  //   two-digit value gets the same rule; three digits keep the module rule; fails_when=short integers match any line in a file that
  //   mentions the module again (#4312: 10 -> 11 flagged 194 lines in 11 files), or a derived local stops counting; why_new=only
  //   one-character values were gated; seam=none; no_claim=Python or shell bindings, and a local helper function that wraps an
  //   imported name (a short value there needs the constant's name or a binding on the asserting statement)
  test('consumersOf: a one- or two-digit value found through its module counts only beside a binding taken from it (#4312)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-literals-short-'));
    const nl = String.fromCharCode(10);
    const files: Record<string, string> = {
      'test/unrelated.test.ts': ["import { other } from '../lib/retry';", 'expect(items.length).toBe(10);', 'expect(other()).toBe(11);', ''].join(nl),
      'test/prose.test.ts': ['// covers lib/retry', 'expect(rows).toHaveLength(10);', ''].join(nl),
      'test/type-only.test.ts': ["import type { Opts } from '../lib/retry';", 'expect(rows).toHaveLength(10);', ''].join(nl),
      'test/named.test.ts': ['expect(MAX_ITEMS).toBe(10);', ''].join(nl),
      'test/binding.test.ts': ['import {', '  maxItems as limit,', "} from '../lib/retry.js';", 'expect(n).toBe(10);', 'expect(', '  limit(),', ').toBe(10);', ''].join(nl),
      'test/namespace.test.ts': ["import * as retry from '../lib/retry';", 'expect(retry.MAX).toBe(10);', ''].join(nl),
      'test/require.test.ts': ["const { maxItems } = require('../lib/retry');", 'expect(maxItems()).toBe(10);', ''].join(nl),
      'test/derived.test.ts': ["import { listItems } from '../lib/retry';", 'const items = listItems();', 'expect(items).toHaveLength(10);', ''].join(nl),
      'test/hook.test.ts': ['let out;', "beforeAll(() => { out = run('lib/retry.ts'); });", 'expect(out.count).toBe(10);', ''].join(nl),
      'test/multiline.test.ts': ["const r = spawnSync('bun', [", "  path.join(ROOT, 'lib/retry.ts'),", '], { timeout: 1000 });', 'expect(r.status).toBe(10);', ''].join(nl),
    };
    for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); }
    expect(consumersOf(root, Object.keys(files), { name: 'MAX_ITEMS', old: '10', new: '11', file: 'lib/retry.ts' })).toEqual([
      'test/named.test.ts:1', 'test/binding.test.ts:7', 'test/namespace.test.ts:2', 'test/require.test.ts:2',
      'test/derived.test.ts:3', 'test/hook.test.ts:3', 'test/multiline.test.ts:4',
    ]);
    fs.writeFileSync(path.join(root, 'test/negative.test.ts'), ['// covers lib/retry', 'expect(offset).toBe(-10);', ''].join(nl));
    fs.writeFileSync(path.join(root, 'test/negative-import.test.ts'), ["import { offset } from '../lib/retry';", 'expect(offset()).toBe(-10);', ''].join(nl));
    expect(consumersOf(root, ['test/negative.test.ts', 'test/negative-import.test.ts'], { name: 'OFFSET', old: '-10', new: '-11', file: 'lib/retry.ts' })).toEqual(['test/negative-import.test.ts:2']);
    fs.writeFileSync(path.join(root, 'test/wide.test.ts'), ['// covers lib/retry', 'expect(rows).toHaveLength(100);', ''].join(nl));
    expect(consumersOf(root, ['test/wide.test.ts'], { name: 'MAX_ITEMS', old: '100', new: '101', file: 'lib/retry.ts' })).toEqual(['test/wide.test.ts:2']);
    fs.rmSync(root, { recursive: true, force: true });
  });
  test('consumersOf: a module stem is a path fragment, never a bare word, and a one-character old value needs the constant name (GSTA-114 flood: install.sh 2 -> 3 flagged 575 consumers)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-literals-'));
    const nl = String.fromCharCode(10);
    const files: Record<string, string> = {
      'test/wrapper.test.ts': ["import { x } from '../capy/skill/gstack/scripts/install.sh';", 'expect(GSTACK_CAPY_WRAPPER).toBe(2);', ''].join(nl),
      'test/by-path.test.ts': ["const out = run('scripts/install.sh');", 'expect(out.wrapper).toBe(2);', ''].join(nl),
      'test/prose.test.ts': ['// run install first, then check 2 things', 'expect(count).toBe(2);', ''].join(nl),
      'test/other.test.ts': ['expect(install.steps.length).toBe(2);', ''].join(nl),
      'test/retry.test.ts': ["expect(require('../lib/retry.js').TIMEOUT_MS).toBe(5000);", ''].join(nl),
      'test/retry-path.test.ts': ["const mod = require('../lib/retry.js');", 'expect(mod.wait()).toBe(5000);', ''].join(nl),
      'test/retry-bare.test.ts': ["const mod = load('retry.js');", 'expect(mod.wait()).toBe(5000);', ''].join(nl),
      'test/reretry.test.ts': ["const mod = load('preretry.js');", 'expect(mod.wait()).toBe(5000);', ''].join(nl),
      'test/retry-words.test.ts': ['// the retry budget was 5000 once', 'expect(elapsed).toBeLessThan(5000);', ''].join(nl),
    };
    for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); }
    const all = Object.keys(files);
    // A one-character value: only the file that names the constant counts; the path fragment alone is not enough for "2".
    // pregate-literal: GSTACK_CAPY_WRAPPER=3 a fixture's own 2 -> 3 bump, not the shipped wrapper revision
    expect(consumersOf(root, all, { name: 'GSTACK_CAPY_WRAPPER', old: '2', new: '3', file: 'capy/skill/gstack/scripts/install.sh' })).toEqual(['test/wrapper.test.ts:2']);
    // A longer value: the constant's name, the module's full file name, or its stem as a path fragment; the bare word "retry" in prose and "preretry.js" do not count.
    expect(consumersOf(root, all, { name: 'TIMEOUT_MS', old: '5000', new: '9000', file: 'lib/retry.js' })).toEqual(['test/retry.test.ts:1', 'test/retry-path.test.ts:2', 'test/retry-bare.test.ts:2']);
    fs.rmSync(root, { recursive: true, force: true });
  });
  // Value: protects=a one-character old value counts only in a statement that names the constant (its line, or lines that continue it),
  //   so comments, shell positionals and fixture bodies elsewhere in a file that names it are not consumers, while a formatter-split
  //   assertion still is; fails_when=any lone digit in such a file is reported again
  //   (#3492: five false hits on a wrapper 2 -> 3 bump, the same five on 3 -> 4 at v1.91.376.0); why_new=only file-level gating was
  //   tested; seam=none; no_claim=longer values (module-gated as before)
  test('consumersOf: a one-character old value counts only in a statement that names the constant (#3492)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-literals-bound-'));
    const nl = String.fromCharCode(10);
    const files: Record<string, string> = {
      'scripts/install.sh': ['#!/usr/bin/env bash', '#   handing the held lock over (GSTACK_DEMO_LOCK_HELD=1) and,', "#   from revision 2, origin's VERSION read in this run", 'GSTACK_DEMO_WRAPPER=3', ''].join(nl),
      'test/prose.test.ts': ["const rev = read(BOOT).match(/^GSTACK_DEMO_WRAPPER=(\\d+)$/m);", '', '// Field list 2 item 13: lanes relay only the trailer', ''].join(nl),
      'test/stub.test.ts': ["const env = { GSTACK_DEMO_WRAPPER: '9' };", 'const script = [', "  'bash \"$1\" touch --root \"$2\" --pid $$ || exit 9',", '];', ''].join(nl),
      'test/fixture.test.ts': ['// covers the GSTACK_DEMO_WRAPPER readers', "write('src/a.js', 'export default 1;');", "write('src/b.js', 'export default 2;');", ''].join(nl),
      'test/same-line.test.ts': ['expect(GSTACK_DEMO_WRAPPER).toBe(2);', ''].join(nl),
      'test/later.test.ts': ['// readers of the wrapper revision', "it('x', () => { const n = 2; });", 'expect(env.GSTACK_DEMO_WRAPPER).toBe(2);', ''].join(nl),
      'test/split.test.ts': ['expect(read().GSTACK_DEMO_WRAPPER)', '  .toBe(2);', ''].join(nl),
      'test/split-args.test.ts': ['assert.strictEqual(', '  mod.GSTACK_DEMO_WRAPPER,', '  2,', ');', ''].join(nl),
      'test/adjacent.test.ts': ['const rev = mod.GSTACK_DEMO_WRAPPER;', 'const two = 2;', ''].join(nl),
    };
    for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); }
    expect(consumersOf(root, Object.keys(files), { name: 'GSTACK_DEMO_WRAPPER', old: '2', new: '3', file: 'scripts/install.sh' })).toEqual(['test/same-line.test.ts:1', 'test/later.test.ts:3', 'test/split.test.ts:2', 'test/split-args.test.ts:3']);
    fs.rmSync(root, { recursive: true, force: true });
  });
  // Value: protects=a one-character call-site literal (`attempts: 1`) counts only in a file that also names the changed module, on a line
  //   naming the call-site name, because `attempts`, `limit` and `cap` are ordinary words across a test tree; fails_when=any file with
  //   the word and a lone `1` is reported again (gstack-evals#97: `retry: { attempts: 1 }` -> `JUDGE_RETRY` raised 11 false hits,
  //   GSTA-2); why_new=call-site names had only the constant-name gate; seam=none; no_claim=constant names (previous test)
  test('consumersOf: a one-character call-site literal needs the changed module in the file and the name on its line (gstack-evals#97)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-literals-call-'));
    const nl = String.fromCharCode(10);
    const files: Record<string, string> = {
      'tests/grid.test.ts': ['const grid = { tasks: ["a"], attempts: 1, n_concurrent: 4 };', ''].join(nl),
      'tests/replay.test.ts': ['// attempts are counted per finding', 'expect(r.findings.length).toBe(1);', ''].join(nl),
      'tests/proxy.test.ts': ["import { retryBudget } from '../lanes/proxy';", 'const cell = { trial: 1, attempt: 1 };', 'expect(retryBudget().attempts).toBeGreaterThan(0);', ''].join(nl),
      'tests/judge-run.test.ts': ["import { run } from '../lanes/review-noloss/judge-run';", 'const n = 1;', 'expect(run({ retry: { attempts: 1 } }).sent).toBe(n);', ''].join(nl),
    };
    for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); }
    expect(consumersOf(root, Object.keys(files), { name: 'attempts', old: '1', new: '3', file: 'lanes/review-noloss/judge-run.ts' })).toEqual(['tests/judge-run.test.ts:3']);
    fs.rmSync(root, { recursive: true, force: true });
  });
  // Value: protects=a call-site literal of any length (`limit: 120`) counts only in a file that also names the changed module, while a
  //   test that imports the module still fails on the old value; fails_when=a file that only uses the word and holds the old number is
  //   reported again (#4478: a rate limit lowered from 120 to 30 flagged 30 unrelated test files), or the importer stops being reported;
  //   why_new=the module gate covered one-character values only; seam=none; no_claim=a wrapper or barrel that never names the module
  test('consumersOf: a longer call-site literal also needs the changed module in the file; an importer of it still counts (#4478)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-literals-call-long-'));
    const nl = String.fromCharCode(10);
    const files: Record<string, string> = {
      'tests/pagination.test.ts': ['const page = await list({ limit: 50 });', 'expect(page.rows.length).toBeLessThanOrEqual(120);', ''].join(nl),
      'tests/upload.test.ts': ['// the size limit is checked before the upload starts', 'expect(chunk(120)).toHaveLength(3);', ''].join(nl),
      'tests/sibling.test.ts': ["import { quota } from '../src/rate-limits-v2';", 'expect(quota().limit).toBe(120);', ''].join(nl),
      'tests/rate-limits.test.ts': ["import { SEND_RATE } from '../src/rate-limits';", 'expect(SEND_RATE.limit).toBe(120);', ''].join(nl),
      'tests/send.test.ts': ["import { send } from '../src/rate-limits.ts';", 'const burst = 120;', 'expect(send(burst).ok).toBe(true);', ''].join(nl),
      'tests/send-limit.test.ts': ['expect(SEND_LIMIT).toBe(120);', ''].join(nl),
    };
    for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); }
    expect(consumersOf(root, Object.keys(files), { name: 'limit', old: '120', new: '30', file: 'src/rate-limits.ts' })).toEqual(['tests/rate-limits.test.ts:2', 'tests/send.test.ts:2']);
    expect(consumersOf(root, Object.keys(files), { name: 'SEND_LIMIT', old: '120', new: '30', file: 'src/other.ts' })).toEqual(['tests/send-limit.test.ts:1']);
    fs.rmSync(root, { recursive: true, force: true });
  });
  // Value: protects=a test that keeps an old value on purpose (the refused input after a minimum-version bump) can waive that one line
  //   with a `pregate-literal: NAME=value reason` comment, while every other old-value line, a marker for another constant or value,
  //   a marker with no reason (a bare `*/`, `**/` or `* */` closer is not a reason) and marker text inside a string still count, and a line marked
  //   for one constant can still be waived for another by the comment line above; fails_when=the waiver widens past its line or a stray
  //   marker clears a real consumer (#3490, gbrain#7690); why_new=the only escape was warn: ["literals"] for every constant;
  //   seam=none; no_claim=the policy file (no key exists; see the config test)
  test('consumersOf: a pregate-literal marker waives only its own line, for its own constant and old value, with a reason (#3490)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-literals-waiver-'));
    const nl = String.fromCharCode(10);
    const files: Record<string, string> = {
      'test/runtime.test.ts': [
        "import { MIN_RUNTIME, checkRuntime } from '../src/runtime';",
        "expect(checkRuntime('1.4.0')).toBe('refused'); // pregate-literal: MIN_RUNTIME='1.4.0' refused input below the minimum",
        "// pregate-literal: MIN_RUNTIME=1.4.0 the oldest runtime we still name in the error",
        "expect(message('1.4.0')).toContain('upgrade');",
        "expect(MIN_RUNTIME).toBe('1.4.0');",
        ''].join(nl),
      'test/other-name.test.ts': ["import { MIN_RUNTIME } from '../src/runtime';", "expect(checkRuntime('1.4.0')).toBe('refused'); // pregate-literal: MAX_RUNTIME='1.4.0' wrong constant", ''].join(nl),
      'test/other-value.test.ts': ["import { MIN_RUNTIME } from '../src/runtime';", "expect(checkRuntime('1.4.0')).toBe('refused'); // pregate-literal: MIN_RUNTIME='1.3.9' wrong value", ''].join(nl),
      'test/no-reason.test.ts': ["import { MIN_RUNTIME } from '../src/runtime';", "expect(checkRuntime('1.4.0')).toBe('refused'); // pregate-literal: MIN_RUNTIME='1.4.0'", ''].join(nl),
      'test/in-string.test.ts': ["import { MIN_RUNTIME } from '../src/runtime';", "const src = \"expect(v('1.4.0')); // pregate-literal: MIN_RUNTIME='1.4.0' looks waived\"; check('1.4.0');", ''].join(nl),
      'test/two-above.test.ts': ["import { MIN_RUNTIME } from '../src/runtime';", "// pregate-literal: MIN_RUNTIME='1.4.0' too far above", '', "expect(checkRuntime('1.4.0')).toBe('refused');", ''].join(nl),
      'test/all-waived.test.ts': ["import { MIN_RUNTIME } from '../src/runtime';", "expect(checkRuntime('1.4.0')).toBe('refused'); # pregate-literal: MIN_RUNTIME='1.4.0' refused input", ''].join(nl),
      'test/block-no-reason.test.ts': ["import { MIN_RUNTIME } from '../src/runtime';", "expect(checkRuntime('1.4.0')).toBe('refused'); /* pregate-literal: MIN_RUNTIME='1.4.0' */", ''].join(nl),
      'test/block-stars.test.ts': ["import { MIN_RUNTIME } from '../src/runtime';", "expect(checkRuntime('1.4.0')).toBe('refused'); /* pregate-literal: MIN_RUNTIME='1.4.0' **/", ''].join(nl),
      'test/block-star-space.test.ts': ["import { MIN_RUNTIME } from '../src/runtime';", "expect(checkRuntime('1.4.0')).toBe('refused'); /* pregate-literal: MIN_RUNTIME='1.4.0' * */", ''].join(nl),
      'test/block-stars-reason.test.ts': ["import { MIN_RUNTIME } from '../src/runtime';", "expect(checkRuntime('1.4.0')).toBe('refused'); /* pregate-literal: MIN_RUNTIME='1.4.0' refused input **/", ''].join(nl),
      'test/two-constants.test.ts': ["import { MIN_RUNTIME } from '../src/runtime';", "// pregate-literal: MIN_RUNTIME='1.4.0' lower bound of the refused range", "expect(inRange('1.4.0', '2.0.0')).toBe(false); /* pregate-literal: MAX_RUNTIME='2.0.0' upper bound */", ''].join(nl),
    };
    for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); }
    const change = { name: 'MIN_RUNTIME', old: "'1.4.0'", new: "'1.4.4'", file: 'src/runtime.ts' };
    const waived: LiteralWaiver[] = [];
    const base = (rel: string) => rel === 'test/runtime.test.ts' ? files[rel]!.split(nl).slice(0, 2).join(nl) : null;
    expect(consumersOf(root, Object.keys(files), change, base, waived)).toEqual([
      'test/runtime.test.ts:5', 'test/other-name.test.ts:2', 'test/other-value.test.ts:2', 'test/no-reason.test.ts:2', 'test/in-string.test.ts:2', 'test/two-above.test.ts:4', 'test/block-no-reason.test.ts:2', 'test/block-stars.test.ts:2', 'test/block-star-space.test.ts:2',
    ]);
    expect(waived).toEqual([
      { at: 'test/runtime.test.ts:2', reason: 'refused input below the minimum', added: false },
      { at: 'test/runtime.test.ts:4', reason: 'the oldest runtime we still name in the error', added: true },
      { at: 'test/all-waived.test.ts:2', reason: 'refused input', added: true },
      { at: 'test/block-stars-reason.test.ts:2', reason: 'refused input', added: true },
      { at: 'test/two-constants.test.ts:3', reason: 'lower bound of the refused range', added: true },
    ]);
    fs.rmSync(root, { recursive: true, force: true });
  });
  test('consumersOf: a history row is skipped only when this branch added the new-value row to the same table; other old-value lines still count (GST-344)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-literals-history-'));
    const nl = String.fromCharCode(10);
    const head = "import { PROOF_CHECKS } from '../src/proof-checks.ts';";
    const rows = (...ns: number[]) => ns.map(n => `  [${n}, "digest-${n}"],`);
    const files: Record<string, [string[], string[] | null]> = {
      'test/history.test.ts': [[head, 'const versions = [', ...rows(44, 45, 46), '];', 'expect(PROOF_CHECKS).toBe(46);'], [head, 'const versions = [', ...rows(44, 45), '];', 'expect(PROOF_CHECKS).toBe(45);']],
      'test/newest-first.test.ts': [[head, 'const versions = [', ...rows(46, 45, 44), '];'], [head, 'const versions = [', ...rows(45, 44), '];']],
      'test/unextended.test.ts': [[head, 'const versions = [', ...rows(44, 45), '];'], [head, 'const versions = [', ...rows(44, 45), '];']],
      'test/stale-later.test.ts': [[head, 'const versions = [', ...rows(44, 45, 46), '];', 'expect(PROOF_CHECKS).toBe(45);'], [head, 'const versions = [', ...rows(44, 45), '];', 'expect(PROOF_CHECKS).toBe(45);']],
      'test/two-tables.test.ts': [[head, 'const a = [', ...rows(44, 45), '];', 'const b = [', ...rows(45, 46), '];'], [head, 'const a = [', ...rows(44, 45), '];', 'const b = [', ...rows(45), '];']],
      'test/boundary.test.ts': [[head, 'test.each([', ...rows(45, 46), '])("%d", () => {});'], [head, 'test.each([', ...rows(45, 46), '])("%d", () => {});']],
      'test/new-file.test.ts': [[head, 'const versions = [', ...rows(45, 46), '];'], null],
      'test/same-line.test.ts': [[head, 'const versions = [', '  [45, "digest-45"], expect(PROOF_CHECKS).toBe(45),', '  [46, "digest-46"],', '];'], [head, 'const versions = [', '  [45, "digest-45"], expect(PROOF_CHECKS).toBe(45),', '];']],
    };
    for (const [rel, [now]] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), now.join(nl) + nl); }
    const baseText = (rel: string) => files[rel]?.[1]?.join(nl) ?? null;
    const lineOf = (rel: string, text: string) => `${rel}:${files[rel]![0].indexOf(text) + 1}`;
    expect(consumersOf(root, Object.keys(files), { name: 'PROOF_CHECKS', old: '45', new: '46', file: 'src/proof-checks.ts' }, baseText).sort()).toEqual([
      lineOf('test/boundary.test.ts', '  [45, "digest-45"],'),
      lineOf('test/same-line.test.ts', '  [45, "digest-45"], expect(PROOF_CHECKS).toBe(45),'),
      lineOf('test/stale-later.test.ts', 'expect(PROOF_CHECKS).toBe(45);'),
      lineOf('test/two-tables.test.ts', '  [45, "digest-45"],'),
      lineOf('test/unextended.test.ts', '  [45, "digest-45"],'),
    ].sort());
    fs.writeFileSync(path.join(root, 'test/versions.test.ts'), ["import { SCHEMA } from '../src/schema.ts';", 'const history = [', "  ['v3', 'a'],", '  ["v4", \'b\'],', '];', ''].join(nl));
    const strings = (rel: string) => rel === 'test/versions.test.ts' ? ["import { SCHEMA } from '../src/schema.ts';", 'const history = [', "  ['v3', 'a'],", '];'].join(nl) : null;
    expect(consumersOf(root, ['test/versions.test.ts'], { name: 'SCHEMA', old: "'v3'", new: "'v4'", file: 'src/schema.ts' }, strings)).toEqual([]);
    expect(consumersOf(root, ['test/versions.test.ts'], { name: 'SCHEMA', old: "'v3'", new: "'v4'", file: 'src/schema.ts' }, () => undefined)).toEqual(['test/versions.test.ts:3']);
    fs.writeFileSync(path.join(root, 'test/semver.test.ts'), ["import { RELEASE } from '../src/release.ts';", 'const history = [', "  ['1.2.3', 'a'],", "  ['1.2.4', 'b'],", '];', ''].join(nl));
    expect(consumersOf(root, ['test/semver.test.ts'], { name: 'RELEASE', old: "'1.2.3'", new: "'1.2.4'", file: 'src/release.ts' }, () => null)).toEqual([]);
    expect(consumersOf(root, ['test/semver.test.ts'], { name: 'RELEASE', old: "'1.2.3'", new: "'1.2.4'", file: 'src/release.ts' }, () => "  ['1.2.4', 'b'],")).toEqual(['test/semver.test.ts:3']);
    fs.writeFileSync(path.join(root, 'test/big.test.ts'), [head, 'const versions = [', ...Array.from({ length: 20_000 }, () => '  [45, "x"],'), '  [46, "y"],', '];', ...Array.from({ length: 20_000 }, () => ''), ''].join(nl));
    expect(consumersOf(root, ['test/big.test.ts'], { name: 'PROOF_CHECKS', old: '45', new: '46', file: 'src/proof-checks.ts' }, () => ['', ...Array.from({ length: 20_000 }, () => '')].join(nl))).toEqual([]);
    fs.rmSync(root, { recursive: true, force: true });
  });
  test('runner summaries: bun, node --test, vitest, jest, pytest, zero-run', () => {
    expect(parseSummary(' 12 pass\n 1 fail\nRan 13 tests across 2 files.')).toEqual({ executed: 13, skipped: 0, failed: 1 });
    expect(parseSummary('# tests 4\n# pass 4\n# fail 0')).toEqual({ executed: 4, skipped: 0, failed: 0 });
    expect(parseSummary('Tests  2 failed | 8 passed (10)')).toEqual({ executed: 10, skipped: 0, failed: 2 });
    expect(parseSummary('Tests:       1 failed, 7 passed, 8 total')).toEqual({ executed: 8, skipped: 0, failed: 1 });
    expect(parseSummary('===== 3 passed in 0.1s =====')).toEqual({ executed: 3, skipped: 0, failed: 0 });
    expect(parseSummary('No tests found')).toEqual({ executed: 0, skipped: 0, failed: 0 });
    // Playwright lists the failed tests between its counts, so each count line is read on its own.
    expect(parseSummary('  2 failed\n    [e2e] › a.spec.ts:9:1 › one\n    [e2e] › b.spec.ts:4:1 › two\n  1 flaky\n    [e2e] › c.spec.ts:2:1 › three\n  3 skipped\n  135 passed (3.0m)', 'npx playwright test {files}')).toEqual({ executed: 138, skipped: 3, failed: 2 });
    expect(parseSummary('  137 passed (1.1m)', 'npx playwright test {files}')).toEqual({ executed: 137, skipped: 0, failed: 0 });
    expect(parseSummary('  3 failed\n    [e2e] › a.spec.ts:9:1 › one\n  1 interrupted\n  2 did not run', 'npx playwright test {files}')).toEqual({ executed: 4, skipped: 0, failed: 4 });
    expect(parseSummary('  5 skipped', 'npx playwright test {files}')).toEqual({ executed: 0, skipped: 5, failed: 0 });
    // A test's own output that looks like a count is not the summary: the last count lines are.
    expect(parseSummary('  0 passed\n  1 failed\n    [e2e] › a.spec.ts:9:1 › one\n  4 passed (2.0s)', 'npx playwright test {files}')).toEqual({ executed: 5, skipped: 0, failed: 1 });
    expect(parseSummary('ok')).toEqual({ executed: null, skipped: null, failed: null });
  });
  test('config: unknown keys, secrets in warn, a runner without {files} and an uncontained glob are PREGATE_CONFIG_INVALID', () => {
    const codes = (c: unknown) => validateConfig(c, CHECK_IDS).map(e => `${e.code}:${e.path}`);
    expect(codes(BASE_PREGATE)).toEqual([]);
    expect(codes({ warn: ['secrets'] })).toEqual(['PREGATE_CONFIG_INVALID:warn']);
    expect(codes({ warn: ['bogus'] })).toEqual(['PREGATE_CONFIG_INVALID:warn']);
    expect(codes({ runner: 'bun test' })).toEqual(['PREGATE_CONFIG_INVALID:runner']);
    expect(codes({ dependencies: { '../x': [] } })).toEqual(['PREGATE_CONFIG_INVALID:dependencies["../x"]']);
    expect(codes({ empty_lanes: 'docs/**' })).toEqual(['PREGATE_CONFIG_INVALID:empty_lanes']);
    expect(codes({ empty_lanes: ['../x'] })).toEqual(['PREGATE_CONFIG_INVALID:empty_lanes[0]']);
    expect(codes({ empty_lanes: ['notes/**/*.md'] })).toEqual([]);
    expect(codes({ selection: { 'ci/job': 'x' } })).toEqual(['PREGATE_CONFIG_INVALID:selection["ci/job"]']);
    expect(codes({ extra: 1 })).toEqual(['PREGATE_CONFIG_INVALID:extra']);
  });
});

describe('docs/no-tests empty lane', () => {
  const docs = [
    '.work/round-3-plan.md', 'pkg/.work/notes.md', 'notes/redproof.md', 'notes/REDPROOF.md',
    'notes/round-3.red-proof.md', 'docs/evidence.md', 'docs/guide.md', 'Docs/Guide.MD',
    'documentation/index.md', 'plans/2026-10-16.md', 'README.md', 'lib/README.md',
    'CHANGELOG.md', 'LICENSE', 'CITATION.cff', './CITATION.cff',
    'notes/implementation-plan.md', 'notes/planning.md', 'src/plan.md',
    'prompts/system.md', 'src/notes.md', 'src/explanation.md', 'planet.md', 'my-docs/guide.md', 'notes/scratch.md',
  ];
  const blocked = [
    'lib/orphan.js', 'src/app.ts', 'bin/tool', 'scripts/gen.sh', 'notes/scratch.txt',
    'docs/example.ts', 'test/fixtures/plan.md', 'test/plans/plan.md', '__tests__/redproof.md',
    'NOTES.cff', 'citation.cff', 'Citation.cff', 'CITATION.CFF', 'foo-CITATION.cff',
    'docs/CITATION.cff', 'sub/CITATION.cff', 'test/CITATION.cff', 'test/fixtures/CITATION.cff', 'bin/CITATION.cff',
  ];
  test('markdown qualifies, including unmarked names; source, test trees and non-markdown do not', () => {
    for (const file of docs) expect(isDocsEmptyLane(file)).toBe(true);
    for (const file of blocked) expect(isDocsEmptyLane(file)).toBe(false);
  });
  test('empty_lanes adds documentation globs and cannot clear source code or a test-tree file', () => {
    expect(isDocsEmptyLane('notes/scratch.txt')).toBe(false);
    expect(isDocsEmptyLane('notes/scratch.txt', ['notes/**/*.txt'])).toBe(true);
    expect(isDocsEmptyLane('lib/orphan.js', ['**', 'lib/**', '**/*.js'])).toBe(false);
    expect(isDocsEmptyLane('docs/example.ts', ['docs/**'])).toBe(false);
    expect(isDocsEmptyLane('bin/tool', ['bin/**'])).toBe(false);
    expect(isDocsEmptyLane('test/fixtures/plan.md', ['**/*.md', 'test/**'])).toBe(false);
  });
});

describe('gstack-pregate (bin)', () => {
  test('--help prints the exit table and both stages; unknown commands and checks are usage (2)', () => {
    const repo = fixture();
    const help = runBin(repo, 'gstack-pregate', ['--help']);
    expect(help.out).toContain('Exit codes: 0 ok · 1 fail · 2 usage · 3 refused or needs a flag');
    expect(help.out).toContain('stage 1 mechanical preflight (regen, secrets, strays, literals, policy-floor, timing, diff-guard, guards)');
    expect(help.out).toContain('stage 2 test execution (lanes)');
    expect(runBin(repo, 'gstack-pregate', ['bogus']).status).toBe(EXIT.usage);
    expect(pregate(repo, ['--only', 'hermetic']).status).toBe(EXIT.usage);
  });

  test('a clean branch passes every check, runs the selected local lane under pipefail and writes a valid pregate.json with both clocks', () => {
    const repo = fixture();
    commit(repo, { 'lib/util.js': "exports.add = (a, b) => a + b + 0;\n" });
    const r = pregate(repo, []);
    expect(r.status).toBe(EXIT.ok);
    expect(r.out).toMatch(/^preflight {2}regen {5}pass /m);
    expect(r.out).toMatch(/^preflight {2}secrets {3}pass /m);
    expect(r.out).toMatch(/^preflight {2}strays {4}pass /m);
    expect(r.out).toMatch(/^preflight {2}literals {2}pass /m);
    expect(r.out).toMatch(/^preflight {2}guards {4}pass .*no guards declared/m);
    expect(r.out).toMatch(/^tests {6}lanes {5}pass .*1 tests ran in 1 file\(s\), exit 0/m);
    expect(r.out).toMatch(/^stage 1 \(mechanical preflight\): \d+ ms$/m);
    expect(r.out).toMatch(/^stage 2 \(test execution\): \d+ ms$/m);
    expect(r.out).toContain('Tiers ran: unit; requires-remote: none');
    expect(r.out).toMatch(/GSTACK_RESULT: skill=pregate status=complete run=.*pregate\.json/);
    const out = readOut(repo);
    expect(out.schema_version).toBe(1);
    expect(out.tree).toMatch(/^[0-9a-f]{40}$/);
    expect(out.checks.map((c: any) => [c.id, c.status, c.stage])).toEqual([['regen', 'pass', 'preflight'], ['secrets', 'pass', 'preflight'], ['strays', 'pass', 'preflight'], ['literals', 'pass', 'preflight'], ['policy-floor', 'pass', 'preflight'], ['timing', 'pass', 'preflight'], ['diff-guard', 'pass', 'preflight'], ['guards', 'pass', 'preflight'], ['lanes', 'pass', 'tests']]);
    for (const c of out.checks) { expect(c.inputs.tree).toBe(out.tree); expect(typeof c.ms).toBe('number'); }
    expect(check(repo, 'lanes').inputs.command).toMatch(/^[0-9a-f]{64}$/);
    expect(out.verdict).toBe('pass');
    expect(runBin(repo, 'gstack-artifact', ['validate', path.join(repo.work, '.gstack/tmp/pregate.json'), '--as', 'pregate']).status).toBe(EXIT.ok);
  });

  test('p0-4-stale-goldens: regen fails with the exact write command; the tree is untouched', () => {
    const repo = fixture();
    commit(repo, { 'src/version.js': "module.exports = { VERSION: '1.1.0' };\n" });
    const r = pregate(repo, ['--stage', 'preflight']);
    expect(r.status).toBe(EXIT.fail);
    expect(r.out).toMatch(/^preflight {2}regen {5}fail .*1 stale: generated\/digest\.md \(REGEN_STALE\)/m);
    expect(r.out).toContain('regen: regen digest: stale');
    expect(r.out).toContain('fix: node gen.js  # then commit generated/**');
    expect(r.err).toContain('(REGEN_STALE)');
    expect(fs.readFileSync(path.join(repo.work, 'generated/digest.md'), 'utf8')).toBe('# digest v1.0.0\n');
    expect(readOut(repo).stage2_ms).toBeUndefined();
  });

  test('missing dependencies: regen is incomplete with REGEN_DEPS_MISSING and the install command, not REGEN_STALE', () => {
    const repo = fixture({
      registry: { entries: [{ id: 'digest', command: 'node gen.js', outputs: ['generated/**'], inputs: ['src/version.js', 'gen.js'] }] },
      baseFiles: {
        'package.json': JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: 'node --test test/*.test.js' }, devDependencies: { 'fixture-dep': '1.0.0' } }, null, 2) + '\n',
        'gen.js': "const fs=require('fs');const {VERSION}=require('./src/version.js');let style='plain';try{style=require('fixture-dep').style;}catch{}fs.writeFileSync('generated/digest.md',`# digest v${VERSION} (${style})\\n`);\n",
        'generated/digest.md': '# digest v1.0.0 (fancy)\n',
      },
    });
    commit(repo, { 'src/version.js': "module.exports = { VERSION: '1.0.0' };\n// touched\n" });
    const r = pregate(repo, ['--stage', 'preflight', '--only', 'regen']);
    expect(r.status).not.toBe(EXIT.ok);
    expect(r.out).toMatch(/^preflight {2}regen {5}incomplete .*dependencies missing; run bun install, then rerun the check \(1 entry unverified: digest\) \(REGEN_DEPS_MISSING\)/m);
    expect(r.err).toContain('(REGEN_DEPS_MISSING)');
    expect(r.out + r.err).not.toContain('REGEN_STALE');
  });

  test('p0-4-scratch-script: zz-probe.sh at the root fails strays (downgraded to warn only when the base config says so); a conventional root file passes', () => {
    const strict = fixture({ pregate: { ...BASE_PREGATE, warn: [] } });
    commit(strict, { 'zz-probe.sh': '#!/bin/sh\necho hi\n', 'CONTRIBUTING.md': '# c\n', 'notes.txt': 'x\n', 'newtop/thing.js': 'module.exports = 1;\n' });
    const r = pregate(strict, ['--stage', 'preflight', '--only', 'strays']);
    expect(r.status).toBe(EXIT.fail);
    expect(r.out).toMatch(/^preflight {2}strays {4}fail .*2 stray file\(s\): notes\.txt zz-probe\.sh \(PREGATE_STRAYS\)/m);
    expect(r.out).toContain('strays: zz-probe.sh: scratch name (zz-probe.sh)');
    expect(r.out).toContain('strays: notes.txt: new file at the repository root');
    expect(r.out).toContain('newtop/thing.js: new top-level directory newtop/');
    expect(r.out).not.toContain('CONTRIBUTING.md:');
    const lenient = fixture();
    commit(lenient, { 'zz-probe.sh': '#!/bin/sh\n' });
    const w = pregate(lenient, ['--stage', 'preflight', '--only', 'strays']);
    expect(w.status).toBe(EXIT.ok);
    expect(w.out).toMatch(/^preflight {2}strays {4}warn .*downgraded to warn by origin\/main@/m);
  });

  test('root CITATION.cff passes strays and docs/no-tests empty lane on a strict policy', () => {
    expect(ROOT_OK.test('CITATION.cff')).toBe(true);
    for (const bad of ['NOTES.cff', 'scratch.txt', 'citation.cff', 'Citation.cff', 'CITATION.CFF', 'foo-CITATION.cff', 'CITATION.cff.bak', 'CITATION.cff.txt']) {
      expect([bad, ROOT_OK.test(bad)]).toEqual([bad, false]);
    }

    const cffOnly = fixture({ pregate: { ...BASE_PREGATE, warn: [] } });
    commit(cffOnly, { 'CITATION.cff': 'cff-version: 1.2.0\nmessage: Cite this repository.\ntitle: Fixture\n' });
    const okOnly = pregate(cffOnly, ['--explain']);
    expect(okOnly.status).toBe(EXIT.ok);
    expect(okOnly.out).toMatch(/^preflight {2}strays {4}pass /m);
    expect(okOnly.out).toMatch(/^tests {6}lanes {5}pass .*docs\/no-tests: 1 documentation file\(s\)/m);
    expect(okOnly.out).toContain('docs/no-tests (empty lane): CITATION.cff');
    expect(okOnly.out).toContain('Tiers ran: (none); requires-remote: none');
    expect(okOnly.err).not.toContain('PREGATE_STRAYS');
    expect(okOnly.err).not.toContain('PREGATE_NO_LANE');
  });

  test('editing root CITATION.cff alongside docs with valid always-run.json stays docs/no-tests without escalating tests', () => {
    const alwaysRunJson = JSON.stringify({ tests: ['test/util.test.js'] }, null, 2) + '\n';
    expect(parseAlwaysRun(alwaysRunJson)).toEqual(['test/util.test.js']);
    const docsPr = fixture({
      pregate: { ...BASE_PREGATE, warn: [] },
      baseFiles: {
        'CITATION.cff': 'cff-version: 1.2.0\nmessage: Cite this repository.\ntitle: Fixture\n',
        '.gstack/always-run.json': alwaysRunJson,
      },
    });
    commit(docsPr, {
      'CITATION.cff': 'cff-version: 1.2.0\nmessage: Cite this repository.\ntitle: Fixture Updated\n',
      'README.md': '# Fixture\n\nUpdated citation docs.\n',
      'docs/guide.md': '# Guide\n\nSee CITATION.cff.\n',
    });
    const okDocs = pregate(docsPr, ['--explain']);
    expect(okDocs.status).toBe(EXIT.ok);
    expect(okDocs.out).toMatch(/^preflight {2}strays {4}pass /m);
    expect(okDocs.out).toMatch(/^tests {6}lanes {5}pass .*docs\/no-tests: 3 documentation file\(s\)/m);
    expect(okDocs.out).toContain('docs/no-tests (empty lane): CITATION.cff README.md docs/guide.md');
    expect(okDocs.out).toContain('Tiers ran: (none); requires-remote: none');
    expect(okDocs.out).not.toContain('test/util.test.js');
    expect(okDocs.err).not.toContain('PREGATE_STRAYS');
    expect(okDocs.err).not.toContain('PREGATE_NO_LANE');
  });

  test('root CITATION.cff works without a policy, skips init TODO, and runs tests that read it', () => {
    const noPolicy = fixture({ pregate: null });
    commit(noPolicy, { 'CITATION.cff': 'cff-version: 1.2.0\ntitle: No Policy\n' });
    const okNoPolicy = pregate(noPolicy, ['--explain']);
    expect(okNoPolicy.status).toBe(EXIT.ok);
    expect(okNoPolicy.out).not.toContain('PREGATE_NO_POLICY');
    expect(okNoPolicy.out).toContain('docs/no-tests (empty lane): CITATION.cff');
    const initRes = runBin(noPolicy, 'gstack-pregate', ['init']);
    expect(initRes.status).toBe(EXIT.ok);
    expect(initRes.out).not.toContain('TODO CITATION.cff');

    // A test that reads CITATION.cff still runs instead of becoming an empty lane.
    const tested = fixture({ pregate: { ...BASE_PREGATE, warn: [] } });
    tested.git('checkout', '-q', 'main');
    write(tested.work, 'CITATION.cff', 'cff-version: 1.2.0\ntitle: Tested\n');
    write(tested.work, 'test/citation-schema.test.js', "const test = require('node:test');\nconst fs = require('node:fs');\ntest('reads citation', () => { fs.readFileSync('CITATION.cff', 'utf8'); });\n");
    tested.git('add', '-A');
    tested.git('commit', '-q', '-m', 'add citation test');
    tested.git('push', '-q', 'origin', 'main');
    tested.git('checkout', '-q', 'feature');
    tested.git('reset', '--hard', 'main');
    commit(tested, { 'CITATION.cff': 'cff-version: 1.2.0\ntitle: Tested v2\n' });
    const okTested = pregate(tested, ['--only', 'lanes', '--explain']);
    expect(okTested.status).toBe(EXIT.ok);
    expect(okTested.out).toContain('test/citation-schema.test.js ← CITATION.cff');
    expect(okTested.out).toMatch(/^tests {6}lanes {5}pass .*1 tests ran in 1 file\(s\), exit 0/m);
    expect(okTested.out).not.toContain('docs/no-tests');
  });

  test('wrong-case, prefixed, arbitrary .cff and nested CITATION.cff files still fail strays or lanes', () => {
    const badRoot = fixture({ pregate: { ...BASE_PREGATE, warn: [] } });
    commit(badRoot, {
      'NOTES.cff': 'cff-version: 1.2.0\n',
      'scratch.txt': 'scratch\n',
      'citation.cff': 'cff-version: 1.2.0\n',
      'foo-CITATION.cff': 'cff-version: 1.2.0\n',
    });
    const strayFail = pregate(badRoot, ['--stage', 'preflight', '--only', 'strays']);
    expect(strayFail.status).toBe(EXIT.fail);
    expect(strayFail.out).toMatch(/^preflight {2}strays {4}fail .*4 stray file\(s\):/m);
    expect(strayFail.out).toContain('strays: NOTES.cff: new file at the repository root');
    expect(strayFail.out).toContain('strays: citation.cff: new file at the repository root');
    expect(strayFail.out).toContain('strays: foo-CITATION.cff: new file at the repository root');
    expect(strayFail.out).toContain('strays: scratch.txt: scratch name (scratch.txt)');
    expect(strayFail.err).toContain('(PREGATE_STRAYS)');

    const laneFail = pregate(badRoot, ['--only', 'lanes']);
    expect(laneFail.status).toBe(EXIT.fail);
    expect(laneFail.err).toContain('(PREGATE_NO_LANE)');
    for (const bad of ['NOTES.cff', 'citation.cff', 'foo-CITATION.cff', 'scratch.txt']) {
      expect(laneFail.out).toContain(`${bad} has no test lane`);
    }

    // Nested CITATION.cff without a lane declaration still fails PREGATE_NO_LANE.
    const nested = fixture({ pregate: { ...BASE_PREGATE, warn: [], dependencies: { 'bin/tool': ['test/tool-cli.test.js'] } } });
    commit(nested, { 'docs/CITATION.cff': 'cff-version: 1.2.0\n' });
    const nestedFail = pregate(nested, ['--only', 'lanes']);
    expect(nestedFail.status).toBe(EXIT.fail);
    expect(nestedFail.err).toContain('(PREGATE_NO_LANE)');
    expect(nestedFail.out).toContain('docs/CITATION.cff has no test lane');
  });

  test('GST-1211: probe.py and temporal-*.test.ts are not scratch names; zz-*, tmp*, scratch* and editor leftovers still are', () => {
    const repo = fixture({ pregate: { ...BASE_PREGATE, warn: [] } });
    commit(repo, { 'docs/comparison-systems/ext-temporal-graph/shipped-0.31/probe.py': 'print(1)\n', 'test/eval/temporal-graph-shipped.test.ts': 'export {};\n' });
    const ok = pregate(repo, ['--stage', 'preflight', '--only', 'strays']);
    expect(ok.status).toBe(EXIT.ok);
    expect(ok.out).toMatch(/^preflight {2}strays {4}pass /m);
    commit(repo, { 'docs/zz-notes.md': '# n\n', 'lib/tmp.ts': 'export {};\n', 'test/scratch.py': 'pass\n', 'lib/util.js.orig': 'x\n' });
    const r = pregate(repo, ['--stage', 'preflight', '--only', 'strays']);
    expect(r.status).toBe(EXIT.fail);
    expect(r.out).toMatch(/^preflight {2}strays {4}fail .*4 stray file\(s\)/m);
    for (const f of ['docs/zz-notes.md', 'lib/tmp.ts', 'test/scratch.py', 'lib/util.js.orig']) expect(r.out).toContain(`strays: ${f}: scratch name (${f.split('/').pop()})`);
    expect(r.out).not.toContain('probe.py: scratch name');
    expect(r.out).not.toContain('temporal-graph-shipped.test.ts: scratch name');
  });

  // Value: protects=real modules whose names only start with tmp/scratch (tmp-watch.js, tmpfs-mount.js, scratchpad.ts) pass strays; fails_when=STRAY_NAME treats tmp or scratch as a bare prefix again
  //   why_new=GST-1211 covers zz-*, probe.py and temporal-*, never a tmp- or scratch-prefixed real module (GST-1944, ALPH-74); seam=none
  test('GST-1944: tmp and scratch match as a whole stem only; tmp-watch.js, tmpfs-mount.js and scratchpad.ts are not scratch names', () => {
    for (const name of ['tmp-watch.js', 'tmpfs-mount.js', 'tmpl.ts', 'scratchpad.ts', 'scratch-card.tsx', 'tmp_cleanup.py', 'tmp-repro.ts', 'scratch-probe.sh']) expect([name, STRAY_NAME.test(name)]).toEqual([name, false]);
    for (const name of ['tmp', 'tmp.js', 'tmp2.js', 'tmp_1.txt', 'tmp-1.js', 'TMP.js', 'Tmp.md', 'scratch', 'scratch.md', 'scratch2.ts', 'scratch_3.py', 'SCRATCH.txt', 'zz-anything', 'zz-watch.js', 'notes.tmp', 'util.js.orig']) expect([name, STRAY_NAME.test(name)]).toEqual([name, true]);
    const repo = fixture({ pregate: { ...BASE_PREGATE, warn: [] } });
    commit(repo, { 'lib/server/disk-space/tmp-watch.js': 'module.exports = 1;\n', 'lib/server/disk-space/tmpfs-mount.js': 'module.exports = 2;\n', 'lib/scratchpad.js': 'module.exports = 3;\n' });
    const ok = pregate(repo, ['--stage', 'preflight', '--only', 'strays']);
    expect(ok.status).toBe(EXIT.ok);
    expect(ok.out).toMatch(/^preflight {2}strays {4}pass /m);
    commit(repo, { 'lib/tmp.js': 'x\n', 'lib/tmp2.js': 'x\n', 'lib/tmp_1.txt': 'x\n', 'docs/TMP.js': 'x\n', 'docs/scratch.md': 'x\n', 'lib/scratch2.ts': 'x\n', 'lib/zz-anything': 'x\n', 'lib/tmp': 'x\n' });
    const r = pregate(repo, ['--stage', 'preflight', '--only', 'strays']);
    expect(r.status).toBe(EXIT.fail);
    expect(r.out).toMatch(/^preflight {2}strays {4}fail .*8 stray file\(s\)/m);
    for (const f of ['lib/tmp.js', 'lib/tmp2.js', 'lib/tmp_1.txt', 'docs/TMP.js', 'docs/scratch.md', 'lib/scratch2.ts', 'lib/zz-anything', 'lib/tmp']) expect(r.out).toContain(`strays: ${f}: scratch name (${f.split('/').pop()})`);
    expect(r.out).not.toContain('tmp-watch.js: scratch name');
    expect(r.out).not.toContain('tmpfs-mount.js: scratch name');
    expect(r.out).not.toContain('scratchpad.js: scratch name');
  });

  test('p0-4-heavy-old-constant: a nightly-only test still asserting the old literal fails literals with file:line', () => {
    const repo = fixture();
    commit(repo, { 'lib/retry.js': "exports.MAX_RETRIES = 3;\nexports.TIMEOUT_MS = 9000;\nexports.retry = (fn) => fn();\n" });
    const r = pregate(repo, ['--stage', 'preflight', '--only', 'literals']);
    expect(r.status).toBe(EXIT.fail);
    expect(r.out).toContain('literals: test/nightly/retry-heavy.test.js:3: TIMEOUT_MS still 5000 (now 9000 in lib/retry.js)');
    expect(r.out).not.toContain('test/retry.test.js');
    expect(r.err).toContain('(PREGATE_LITERALS)');
    // Updating the consumer clears it.
    commit(repo, { 'test/nightly/retry-heavy.test.js': "const test = require('node:test');\nconst assert = require('node:assert');\ntest('heavy', () => assert.strictEqual(require('../../lib/retry.js').TIMEOUT_MS, 9000));\n" });
    expect(pregate(repo, ['--stage', 'preflight', '--only', 'literals']).status).toBe(EXIT.ok);
  });

  test('GST-1211: a new object literal beside an existing `limit: 10` passes literals; editing that existing value still fails', () => {
    const repo = fixture({ baseFiles: { 'lib/query.js': 'exports.page = () => ({ limit: 10 });\n', 'test/query.test.js': "const test = require('node:test');\nconst assert = require('node:assert');\nconst { page } = require('../lib/query.js');\ntest('pages by ten', () => assert.strictEqual(page().limit, 10));\n" } });
    commit(repo, { 'lib/query.js': "exports.page = () => ({ limit: 10 });\nexports.selection = { order: 'asc', limit: 300 };\n" });
    const ok = pregate(repo, ['--stage', 'preflight', '--only', 'literals']);
    expect(ok.status).toBe(EXIT.ok);
    expect(ok.out).not.toContain('test/query.test.js');
    commit(repo, { 'lib/query.js': "exports.page = () => ({ limit: 20 });\nexports.selection = { order: 'asc', limit: 300 };\n" });
    const r = pregate(repo, ['--stage', 'preflight', '--only', 'literals']);
    expect(r.status).toBe(EXIT.fail);
    expect(r.out).toContain('literals: test/query.test.js:4: limit still 10 (now 20 in lib/query.js)');
  });

  // Value: protects=a real stale one-character constant still fails literals end to end after the #3492 narrowing, and an incidental
  //   digit in the same file is not what it reports; fails_when=the statement binding drops a named assertion; why_new=only
  //   multi-character values had a bin-level control; seam=none; no_claim=two-character values
  test('#3492 control: a one-character constant change still fails literals on the test that asserts the old value by name', () => {
    const repo = fixture();
    commit(repo, { 'test/nightly/retries.test.js': "const test = require('node:test');\nconst assert = require('node:assert');\n// covers 3 retry shapes\nconst { MAX_RETRIES } = require('../../lib/retry.js');\ntest('retries', () => assert.strictEqual(\n  MAX_RETRIES,\n  3,\n));\n" });
    commit(repo, { 'lib/retry.js': "exports.MAX_RETRIES = 4;\nexports.TIMEOUT_MS = 5000;\nexports.retry = (fn) => fn();\n" });
    const r = pregate(repo, ['--stage', 'preflight', '--only', 'literals']);
    expect(r.status).toBe(EXIT.fail);
    expect(r.out).toContain('literals: test/nightly/retries.test.js:7: MAX_RETRIES still 3 (now 4 in lib/retry.js)');
    expect(r.err).toContain('(PREGATE_LITERALS)');
  });

  // Value: protects=end to end, a marked refused-input line passes literals and the run names the waiver, flagging one this branch
  //   added; a branch policy cannot add a literals waiver; fails_when=the check ignores markers, hides a waiver, or the policy grows a
  //   literals key (#3490); why_new=no waiver existed; seam=none; no_claim=gstack-gate-diff tagging
  test('#3490: a pregate-literal marker passes literals for its line and the run lists the waiver as added on this branch', () => {
    const repo = fixture();
    commit(repo, { 'test/nightly/retries.test.js': "const test = require('node:test');\nconst assert = require('node:assert');\nconst { MAX_RETRIES, retry } = require('../../lib/retry.js');\n// pregate-literal: MAX_RETRIES=3 the old cap is the input the guard must refuse\ntest('refuses 3', () => assert.throws(() => retry(() => 0, { MAX_RETRIES: 3 })));\n" });
    commit(repo, { 'lib/retry.js': "exports.MAX_RETRIES = 4;\nexports.TIMEOUT_MS = 5000;\nexports.retry = (fn) => fn();\n", 'test/retry.test.js': "const test = require('node:test');\nconst assert = require('node:assert');\nconst { MAX_RETRIES } = require('../lib/retry.js');\ntest('retries four times', () => assert.strictEqual(MAX_RETRIES, 4));\n" });
    const r = pregate(repo, ['--stage', 'preflight', '--only', 'literals']);
    expect(r.status).toBe(EXIT.ok);
    expect(r.out).toContain('literals: waived: test/nightly/retries.test.js:5: MAX_RETRIES 3 (the old cap is the input the guard must refuse; marker added on this branch)');
    expect(validateConfig({ ...BASE_PREGATE, literals: { allow: [{ name: 'MAX_RETRIES', value: '3' }] } }).map(e => e.path)).toEqual(['literals']);
  });

  test('GST-344: a history table the branch extends passes literals through the merge-base read; one it does not extend fails', () => {
    const history = (...ns: number[]) => ["const { MAX_RETRIES } = require('../lib/retry.js');", 'const versions = [', ...ns.map(n => `  [${n}, 'digest-${n}'],`), '];', ''].join('\n');
    const repo = fixture({ baseFiles: { 'test/history.test.js': history(2, 3) } });
    const bump = { 'lib/retry.js': "exports.MAX_RETRIES = 4;\nexports.TIMEOUT_MS = 5000;\nexports.retry = (fn) => fn();\n", 'test/retry.test.js': "const test = require('node:test');\nconst assert = require('node:assert');\nconst { MAX_RETRIES } = require('../lib/retry.js');\ntest('retries four times', () => assert.strictEqual(MAX_RETRIES, 4));\n" };
    commit(repo, bump);
    const stale = pregate(repo, ['--stage', 'preflight', '--only', 'literals']);
    expect(stale.status).toBe(EXIT.fail);
    expect(stale.out).toContain('literals: test/history.test.js:4: MAX_RETRIES still 3 (now 4 in lib/retry.js)');
    commit(repo, { 'test/history.test.js': history(2, 3, 4) });
    const r = pregate(repo, ['--stage', 'preflight', '--only', 'literals']);
    expect(r.out).toMatch(/^preflight {2}literals {2}pass /m);
    expect(r.status).toBe(EXIT.ok);
    const renamed = fixture({ baseFiles: { 'test/history.test.js': history(2, 3, 4) } });
    commit(renamed, { ...bump, 'test/history.test.js': null, 'test/versions.test.js': history(2, 3, 4) });
    const held = pregate(renamed, ['--stage', 'preflight', '--only', 'literals']);
    expect(held.status).toBe(EXIT.fail);
    expect(held.out).toContain('literals: test/versions.test.js:4: MAX_RETRIES still 3 (now 4 in lib/retry.js)');
  });

  test('secrets: a credential in an added line fails and cannot be downgraded; a committed-then-removed line is clean', () => {
    const repo = fixture({ pregate: { ...BASE_PREGATE, warn: ['secrets'] } });
    const bad = pregate(repo, ['--stage', 'preflight', '--only', 'secrets']);
    expect(bad.status).toBe(EXIT.refused);
    expect(bad.err).toContain('secrets cannot be downgraded to warn');
    const ok = fixture();
    write(ok.work, 'lib/token.js', `exports.T = 'ghp_${'A'.repeat(36)}';\n`);
    const r = pregate(ok, ['--stage', 'preflight', '--only', 'secrets']);
    expect(r.status).toBe(EXIT.fail);
    expect(r.out).toMatch(/^preflight {2}secrets {3}fail .*credential finding\(s\) in added lines \(github\.pat\) \(PREGATE_SECRETS\)/m);
    expect(r.out).toContain('HIGH github.pat [secret]');
    fs.rmSync(path.join(ok.work, 'lib/token.js'));
    expect(pregate(ok, ['--stage', 'preflight', '--only', 'secrets']).status).toBe(EXIT.ok);
  });

  test('lanes: tracked planning and evidence markdown is docs/no-tests, and an unmapped source file still fails closed', () => {
    // No .gstack/pregate.json on the base: documentation cannot be declared as [].
    const docs = fixture({ pregate: null });
    commit(docs, {
      '.work/round-3-plan.md': '# plan\n\nImplementation notes, not a test subject.\n',
      'notes/redproof.md': '# redproof\n\nThe lane failed, then this note recorded the green run.\n',
      'docs/evidence.md': '# evidence\n',
    });
    const ok = pregate(docs, ['--only', 'lanes', '--explain']);
    expect(ok.status).toBe(EXIT.ok);
    expect(ok.err).not.toContain('PREGATE_NO_LANE');
    expect(ok.out).not.toContain('PREGATE_NO_POLICY');
    expect(ok.out).toMatch(/docs\/no-tests: 3 documentation file\(s\)/);
    expect(ok.out).toContain('.work/round-3-plan.md: docs/no-tests (empty lane)');
    expect(ok.out).toContain('notes/redproof.md: docs/no-tests (empty lane)');
    expect(ok.out).toContain('docs/evidence.md: docs/no-tests (empty lane)');
    expect(ok.out).not.toContain('has no test lane');

    const mixed = fixture({ pregate: null });
    commit(mixed, {
      '.work/round-3-plan.md': '# plan\n',
      'lib/orphan.js': 'exports.lonely = () => 2;\n',
    });
    // With no policy anywhere the unmapped source file is the PREGATE_NO_POLICY warning with a starter (Lane D), still never a pass, and the Markdown stays docs.
    const bad = pregate(mixed, ['--only', 'lanes']);
    expect(bad.status).toBe(EXIT.ok);
    expect(bad.err).not.toContain('PREGATE_NO_LANE');
    expect(bad.out).toContain('(PREGATE_NO_POLICY)');
    expect(bad.out).toContain('lanes: no policy: lib/orphan.js have no test lane');
    expect(bad.out).toContain('docs/no-tests (empty lane): .work/round-3-plan.md');
    expect(bad.out).not.toContain('.work/round-3-plan.md has no test lane');

    const extra = fixture({ pregate: { empty_lanes: ['notes/**/*.txt'], runner: 'node --test {files}' } });
    commit(extra, { 'notes/sketch.txt': 'a note that is not markdown\n' });
    const declared = pregate(extra, ['--only', 'lanes']);
    expect(declared.status).toBe(EXIT.ok);
    expect(declared.err).not.toContain('PREGATE_NO_LANE');
    expect(declared.out).toContain('docs/no-tests (empty lane): notes/sketch.txt');
  });

  test('lanes: unreferenced markdown is docs/no-tests; markdown a test reads selects that test', () => {
    const unread = fixture({ pregate: null });
    commit(unread, {
      'prompts/system.md': '# system\n\nAn unmarked prompt, not a plan or a redproof.\n',
      'notes/scratch.md': '# scratch\n',
    });
    const idle = pregate(unread, ['--only', 'lanes', '--explain']);
    expect(idle.status).toBe(EXIT.ok);
    expect(idle.err).not.toContain('PREGATE_NO_LANE');
    expect(idle.out).toMatch(/docs\/no-tests: 2 documentation file\(s\)/);
    expect(idle.out).toContain('prompts/system.md: docs/no-tests (empty lane)');
    expect(idle.out).toContain('notes/scratch.md: docs/no-tests (empty lane)');
    expect(idle.out).not.toContain('has no test lane');

    const named = fixture({ pregate: null });
    named.git('checkout', '-q', 'main');
    write(named.work, 'prompts/system.md', '# system\n');
    write(named.work, 'test/fixtures/sample.md', '# sample\n');
    write(named.work, 'test/prompt-doc.test.js', "const test = require('node:test');\nconst fs = require('node:fs');\ntest('reads the prompt', () => { fs.readFileSync('prompts/system.md', 'utf8'); });\n");
    write(named.work, 'test/fixture-doc.test.js', "const test = require('node:test');\nconst fs = require('node:fs');\nconst path = require('node:path');\ntest('reads the fixture', () => { fs.readFileSync(path.join('test', 'fixtures', 'sample.md'), 'utf8'); });\n");
    named.git('add', '-A');
    named.git('commit', '-q', '-m', 'tests read markdown');
    named.git('push', '-q', 'origin', 'main');
    named.git('checkout', '-q', 'feature');
    named.git('reset', '--hard', 'main');
    commit(named, {
      'prompts/system.md': '# system\n\nupdated\n',
      'test/fixtures/sample.md': '# sample\n\nupdated\n',
    });
    const r = pregate(named, ['--only', 'lanes', '--explain']);
    expect(r.status).toBe(EXIT.ok);
    expect(r.out).toContain('test/prompt-doc.test.js ← prompts/system.md');
    expect(r.out).toContain('test/fixture-doc.test.js ← test/fixtures/sample.md');
    expect(r.err).not.toContain('PREGATE_NO_LANE');
    expect(r.out).not.toContain('docs/no-tests');
  });

  test('lanes: a test that names a markdown file still runs that test', () => {
    const repo = fixture({ pregate: null });
    repo.git('checkout', '-q', 'main');
    write(repo.work, 'test/readme-doc.test.js', "const test = require('node:test');\nconst fs = require('node:fs');\ntest('reads the readme', () => { fs.readFileSync('docs/README.md', 'utf8'); });\n");
    repo.git('add', '-A');
    repo.git('commit', '-q', '-m', 'name the doc');
    repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', 'feature');
    repo.git('reset', '--hard', 'main');
    commit(repo, { 'docs/README.md': '# docs\n\nupdated evidence\n' });
    const r = pregate(repo, ['--only', 'lanes', '--explain']);
    expect(r.status).toBe(EXIT.ok);
    expect(r.out).toContain('test/readme-doc.test.js ← docs/README.md');
    expect(r.err).not.toContain('PREGATE_NO_LANE');
    expect(r.out).not.toContain('docs/no-tests');
  });

  test('lanes: a touched file with no test lane is FAIL lanes — <file> has no test lane; a declaration or an explicit [] clears it', () => {
    const repo = fixture();
    commit(repo, { 'lib/orphan.js': "exports.lonely = () => 2;\n", 'docs/guide.md': '# guide\n' });
    const r = pregate(repo, ['--stage', 'tests']);
    expect(r.status).toBe(EXIT.fail);
    expect(r.out).toContain('lanes: FAIL lanes — lib/orphan.js has no test lane');
    expect(r.out).not.toContain('docs/guide.md has no test lane');
    expect(r.err).toContain('(PREGATE_NO_LANE)');
    // A declaration on the BASE branch maps it; a declaration only on the branch is unreviewed and ignored.
    commit(repo, { '.gstack/pregate.json': JSON.stringify({ ...BASE_PREGATE, dependencies: { ...BASE_PREGATE.dependencies, 'lib/orphan.js': ['test/util.test.js'] } }) + '\n' });
    expect(pregate(repo, ['--stage', 'tests']).status).toBe(EXIT.fail);
    const head = pregate(repo, ['--stage', 'tests', '--policy-from', 'head']);
    expect(head.status).toBe(EXIT.ok);
    expect(head.out).toContain('policy head (unreviewed) .gstack/pregate.json');
    expect(head.out).toMatch(/^tests {6}lanes {5}pass /m);
  });

  // Value: protects=a branch that adds its own lane in .gstack/pregate.json and fails PREGATE_NO_LANE under the base policy is told why (the base
  // copy is the policy) and given both routes, while the base policy still decides; fails_when=the fix line repeats "declare its lane" with no
  // mention of the base policy, or the run silently reads the head policy and passes; why_new=the circular fix line from gstack-evals #6/#15;
  // seam=fixture repo; no_claim=ship-queue's handling of a head-policy record
  test('lanes: a branch whose own pregate.json adds the lane still fails under the base policy, and the fix names the base copy and --policy-from head', () => {
    const repo = fixture();
    commit(repo, { 'lib/orphan.js': "exports.lonely = () => 2;\n" });
    const plain = pregate(repo, ['--stage', 'tests']);
    expect(plain.status).toBe(EXIT.fail);
    expect(check(repo, 'lanes').fix).not.toContain('--policy-from head');
    commit(repo, { '.gstack/pregate.json': JSON.stringify({ ...BASE_PREGATE, dependencies: { ...BASE_PREGATE.dependencies, 'lib/orphan.js': ['test/util.test.js'] } }) + '\n' });
    const r = pregate(repo, ['--stage', 'tests']);
    expect(r.status).toBe(EXIT.fail);
    expect(r.err).toContain('(PREGATE_NO_LANE)');
    const fix: string = check(repo, 'lanes').fix;
    expect(fix).toMatch(/^this branch edits \.gstack\/pregate\.json, but the policy comes from origin\/main@[0-9a-f]{12}:\.gstack\/pregate\.json so a branch cannot loosen its own gate/);
    expect(fix).toContain('land the policy change in its own PR first, or rerun with --policy-from head --allow-repo-commands');
    expect(fix).toContain('otherwise add a test that names the file');
  });

  // Value: protects=the own-policy fix line appears only when the base or user copy decides and the branch still carries its own
  // pregate.json: a --policy-from head run and a branch that deletes the file get the plain fix; fails_when=the configKind 'head' guard or
  // the status 'D' filter in noLaneFix is dropped; why_new=the head run above passes and never reaches noLaneFix, and no test deletes the
  // pin file on a NO_LANE run; seam=fixture repo; no_claim=the wording of the plain fix
  test('lanes: a head-policy run and a branch that deletes pregate.json get the plain no-lane fix', () => {
    const repo = fixture();
    commit(repo, { 'lib/orphan.js': "exports.lonely = () => 2;\n", '.gstack/pregate.json': JSON.stringify({ ...BASE_PREGATE, dependencies: { ...BASE_PREGATE.dependencies, 'lib/orphan.js': ['test/util.test.js'] } }) + '\n' });
    commit(repo, { 'lib/orphan2.js': "exports.alone = () => 3;\n" });
    const head = pregate(repo, ['--stage', 'tests', '--policy-from', 'head']);
    expect(head.status).toBe(EXIT.fail);
    expect(head.err).toContain('(PREGATE_NO_LANE)');
    expect(check(repo, 'lanes').fix).toMatch(/^add a test that names the file/);
    commit(repo, { '.gstack/pregate.json': null });
    const deleted = pregate(repo, ['--stage', 'tests']);
    expect(deleted.status).toBe(EXIT.fail);
    expect(deleted.err).toContain('(PREGATE_NO_LANE)');
    expect(check(repo, 'lanes').fix).toMatch(/^add a test that names the file/);
  });

  test('lanes: deleted and renamed files select the tests that named them; subprocess targets and computed reads map through declarations and joined literals', () => {
    const repo = fixture();
    repo.git('mv', 'lib/util.js', 'lib/maths.js');
    commit(repo, { 'lib/config.json': '{"limit": 11}\n', 'bin/tool': "#!/usr/bin/env node\nconsole.log('tool');\n// touched\n" });
    const r = pregate(repo, ['--stage', 'tests', '--explain']);
    expect(r.out).toContain('test/util.test.js ← lib/util.js (import) [renamed to lib/maths.js]');
    expect(r.out).toContain('test/config-read.test.js ← lib/config.json (literal) [touched]');
    expect(r.out).toContain('test/tool-cli.test.js ← bin/tool (literal) [touched]');
    expect(r.out).toMatch(/^tests {6}lanes {5}fail /m); // util.test.js still requires ../lib/util.js, which is gone: the lane ran and caught it
    expect(r.out).toContain('(PREGATE_LANE_FAILED)');
    const del = fixture();
    commit(del, { 'lib/config.json': null });
    const d = pregate(del, ['--stage', 'tests', '--explain']);
    expect(d.out).toContain('test/config-read.test.js ← lib/config.json (literal) [deleted]');
  });

  test('p0-4-windows-lane-unrun: a Windows-only test changed on Linux is a persisted requires-remote obligation named by workflow/job, and unsupported expressions are explained', () => {
    const repo = fixture();
    commit(repo, { 'test/windows-paths.test.js': "const test = require('node:test');\ntest('windows paths', () => { /* touched */ });\n" });
    const r = pregate(repo, ['--stage', 'tests', '--explain']);
    expect(r.status).toBe(EXIT.ok);
    expect(r.out).toMatch(/^tests {6}lanes {5}requires-remote .*1 requires-remote obligation\(s\)/m);
    expect(r.out).toContain('requires-remote windows.yml/windows-shard (windows): 1 test(s) — test/windows-paths.test.js');
    expect(r.out).toContain('Tiers ran: unit; requires-remote: windows');
    expect(r.out).toContain('lane windows.yml/windows-shard: 1 files from manifest `node scripts/windows-list.js`');
    expect(r.out).toContain('PREGATE: requires-remote (1 uncleared)');
    const out = readOut(repo);
    expect(out.requires_remote).toEqual([{ lane: 'windows.yml/windows-shard', platform: 'windows', workflow: 'windows.yml', job: 'windows-shard', tests: ['test/windows-paths.test.js'], receipt: null }]);
    // Without a manifest the planner-computed matrix is an unsupported expression: every selected test is conservatively in the lane.
    const bare = fixture({ pregate: { ...BASE_PREGATE, selection: {} } });
    commit(bare, { 'lib/util.js': "exports.add = (a, b) => a + b + 0;\n" });
    const b = pregate(bare, ['--stage', 'tests', '--explain']);
    expect(b.out).toContain('unsupported workflow expression "${{ fromJSON(needs.windows-plan.outputs.matrix) }}" and no selection manifest; treated as unknown');
    expect(b.out).toContain('requires-remote windows.yml/windows-shard (windows): 1 test(s) — test/util.test.js');
  });

  test('p0-4-pipe-hidden-failure: a runner whose failure hides behind | tail is red under pipefail; a zero-run lane is red with exit 0', () => {
    const piped = fixture({ pregate: { ...BASE_PREGATE, runner: 'node --test {files} 2>&1 | tail -n 1' } });
    commit(piped, { 'lib/util.js': "exports.add = (a, b) => a - b;\n" });
    const r = pregate(piped, ['--stage', 'tests']);
    expect(r.status).toBe(EXIT.fail);
    expect(r.out).toMatch(/^tests {6}lanes {5}fail .*local lane exited 1 .*pipefail\) \(PREGATE_LANE_FAILED\)/m);
    expect(r.out).toMatch(/lanes: log: .*lanes\.log/);
    const zero = fixture({ pregate: { ...BASE_PREGATE, runner: 'true {files} && echo "# tests 0"' } });
    commit(zero, { 'lib/util.js': "exports.add = (a, b) => a + b + 0;\n" });
    const z = pregate(zero, ['--stage', 'tests']);
    expect(z.status).toBe(EXIT.fail);
    expect(z.out).toMatch(/^tests {6}lanes {5}fail .*ZERO-RUN: the runner reported 0 tests/m);
  });

  // Value: protects=a runner whose trailing teardown command masks a failing test exit code with exit 0 still fails the lane
  //   with PREGATE_LANE_FAILED and emits PREGATE_TEST fail (never pass), while a passing control stays pass;
  //   fails_when=lanes or supervise trusts exit 0 over a positive runner failure count; seam=gstack-pregate --stage tests
  test('lanes: a runner with counted test failures fails even when a teardown command exits 0', () => {
    const bunApp = {
      'lib/sum.ts': 'export const sum = (a: number, b: number) => a + b;\n',
      'test/sum.test.ts': "import { expect, test } from 'bun:test';\nimport { sum } from '../lib/sum';\ntest('sum', () => expect(sum(1, 2)).toBe(3));\n",
    };
    const makeRepo = (runner: string, files: Record<string, string>, baseFiles?: Record<string, string>) => {
      const repo = fixture({ pregate: { ...BASE_PREGATE, runner }, baseFiles });
      commit(repo, { '.github/workflows/free-tests.yml': null, '.github/workflows/windows.yml': null }, 'no workflows');
      repo.git('push', '-q', 'origin', 'HEAD:main');
      repo.git('fetch', '-q', 'origin');
      commit(repo, files);
      return pregate(repo, ['--stage', 'tests', '--only', 'lanes']);
    };

    const redBun = makeRepo('bun test {files}; echo teardown', { 'lib/sum.ts': 'export const sum = (a: number, b: number) => a + b - 1;\n' }, bunApp);
    expect(redBun.status).toBe(EXIT.fail);
    expect(redBun.err).toContain('PREGATE_TEST: 1/1 test/sum.test.ts fail ');
    expect(redBun.err).not.toContain('PREGATE_TEST: 1/1 test/sum.test.ts pass ');
    expect(redBun.out).toMatch(/^tests {6}lanes {5}fail .*local lane reported 1 failed of 1 ran \(runner exited 0; 1 files; pipefail\) \(PREGATE_LANE_FAILED\)/m);

    const greenBun = makeRepo('bun test {files}; echo teardown', { 'lib/sum.ts': 'export const sum = (a: number, b: number) => b + a;\n' }, bunApp);
    expect(greenBun.status).toBe(EXIT.ok);
    expect(greenBun.err).toContain('PREGATE_TEST: 1/1 test/sum.test.ts pass ');
    expect(greenBun.out).toMatch(/^tests {6}lanes {5}pass .*1 tests ran in 1 file\(s\), exit 0/m);

    const redNode = makeRepo('node --test {files}; echo teardown', { 'lib/util.js': 'exports.add = (a, b) => a - b;\n' });
    expect(redNode.status).toBe(EXIT.fail);
    expect(redNode.out).toMatch(/^tests {6}lanes {5}fail .*local lane reported 1 failed of 1 ran \(runner exited 0; 1 files; pipefail\) \(PREGATE_LANE_FAILED\)/m);

    const quietPytest = makeRepo('node -e "console.log(\'1 failed in 0.01s\')" {files}; echo teardown', { 'lib/util.js': 'exports.add = (a, b) => b + a;\n' });
    expect(quietPytest.status).toBe(EXIT.fail);
    expect(quietPytest.out).toMatch(/^tests {6}lanes {5}fail .*local lane reported 1 failed of 1 ran \(runner exited 0; 1 files; pipefail\) \(PREGATE_LANE_FAILED\)/m);
  }, 60_000);

  // Value: protects=renaming a .gstack/generated.json input to an unreferenced docs path still seeds the generator outputs and
  //   runs tests reading those outputs across staged rename, committed R100 rename, and unstaged delete+untracked, while an
  //   ordinary docs-only rename stays docs/no-tests; fails_when=lane selection only checks touched.path and ignores renamedFrom
  test('lanes: renaming a generated.json input into docs still selects tests reading the generator output across git rename states', () => {
    const baseFiles = {
      'schema/product.json': '{"name":"widget"}\n',
      'generated/catalog.json': '{"items":["widget"]}\n',
      'docs/guide.md': '# Guide\n',
      'scripts/gen-catalog.js': [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "const schema = path.join(process.cwd(), 'schema/product.json');",
        "if (fs.existsSync(schema)) {",
        "  const item = JSON.parse(fs.readFileSync(schema, 'utf8')).name;",
        "  fs.writeFileSync(path.join(process.cwd(), 'generated/catalog.json'), JSON.stringify({ items: [item] }) + '\\n');",
        "}",
      ].join('\n') + '\n',
      'test/index.test.js': [
        "const test = require('node:test');",
        "const assert = require('node:assert/strict');",
        "const fs = require('node:fs');",
        "test('catalog matches schema', () => {",
        "  const catalog = JSON.parse(fs.readFileSync('generated/catalog.json', 'utf8'));",
        "  assert.equal(fs.existsSync('schema/product.json'), true);",
        "  assert.equal(catalog.items.length, 1);",
        "});",
      ].join('\n') + '\n',
      '.gstack/generated.json': JSON.stringify({
        entries: [{ id: 'catalog', inputs: ['schema/**'], outputs: ['generated/catalog.json'], command: 'node scripts/gen-catalog.js' }],
      }, null, 2) + '\n',
    };
    const makeGenRepo = () => {
      const repo = fixture({
        pregate: {
          ...BASE_PREGATE,
          dependencies: { ...BASE_PREGATE.dependencies, 'scripts/**': [] },
        },
        baseFiles,
      });
      commit(repo, { '.github/workflows/free-tests.yml': null, '.github/workflows/windows.yml': null }, 'no workflows');
      repo.git('push', '-q', 'origin', 'HEAD:main');
      repo.git('fetch', '-q', 'origin');
      return repo;
    };

    // 1. Staged git mv schema/product.json -> docs/product.md
    const staged = makeGenRepo();
    staged.git('mv', 'schema/product.json', 'docs/product.md');
    const stagedRes = pregate(staged, ['--stage', 'tests', '--explain']);
    expect(stagedRes.status).toBe(EXIT.fail);
    expect(stagedRes.out).toContain('test/index.test.js ← generated/catalog.json (literal) [generated by catalog]');
    expect(stagedRes.out).toMatch(/^tests {6}lanes {5}fail /m);

    // 2. Committed R100 rename
    const committed = makeGenRepo();
    committed.git('mv', 'schema/product.json', 'docs/product.md');
    committed.git('commit', '-qm', 'rename schema into docs');
    const committedRes = pregate(committed, ['--stage', 'tests', '--explain']);
    expect(committedRes.status).toBe(EXIT.fail);
    expect(committedRes.out).toContain('test/index.test.js ← generated/catalog.json (literal) [generated by catalog]');
    expect(committedRes.out).toMatch(/^tests {6}lanes {5}fail /m);

    // 3. Unstaged delete + untracked copy at the identical tree
    const unstaged = makeGenRepo();
    unstaged.git('mv', 'schema/product.json', 'docs/product.md');
    unstaged.git('reset', '-q', 'HEAD');
    const unstagedRes = pregate(unstaged, ['--stage', 'tests', '--explain']);
    expect(unstagedRes.status).toBe(EXIT.fail);
    expect(unstagedRes.out).toContain('test/index.test.js ← generated/catalog.json (literal) [generated by catalog]');
    expect(unstagedRes.out).toMatch(/^tests {6}lanes {5}fail /m);

    // 3b. Renaming a Markdown generator input inside docs/ (no literal path references anywhere) must bypass docs-only as 'generated input' and run the output's test
    const mdGenRepo = fixture({
      pregate: { ...BASE_PREGATE, dependencies: { ...BASE_PREGATE.dependencies, 'scripts/**': [] } },
      baseFiles: {
        'docs/products/widget.md': '# Widget\n',
        'generated/catalog.json': '{"items":["widget.md"]}\n',
        'scripts/gen-catalog.js': "const fs=require('node:fs');const dir='docs/products';const items=fs.existsSync(dir)?fs.readdirSync(dir).sort():[];fs.writeFileSync('generated/catalog.json',JSON.stringify({items})+'\\n');\n",
        'test/index.test.js': "const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');test('catalog',()=>{const items=JSON.parse(fs.readFileSync('generated/catalog.json','utf8')).items;for(const f of items)assert.equal(fs.existsSync('docs/products/'+f),true);});\n",
        '.gstack/generated.json': JSON.stringify({ entries: [{ id: 'catalog', inputs: ['docs/products/**'], outputs: ['generated/catalog.json'], command: 'node scripts/gen-catalog.js' }] }) + '\n',
      },
    });
    commit(mdGenRepo, { '.github/workflows/free-tests.yml': null, '.github/workflows/windows.yml': null }, 'no workflows');
    mdGenRepo.git('push', '-q', 'origin', 'HEAD:main');
    mdGenRepo.git('fetch', '-q', 'origin');
    fs.mkdirSync(path.join(mdGenRepo.work, 'docs/archive'), { recursive: true });
    mdGenRepo.git('mv', 'docs/products/widget.md', 'docs/archive/widget.md');
    mdGenRepo.git('commit', '-qm', 'move product doc');
    const docsClass = classifyDocsOnly({ root: mdGenRepo.work, base: 'origin/main' });
    expect(docsClass.docsOnly).toBe(false);
    expect(docsClass.refusals.some(r => r.reason === 'generated input')).toBe(true);
    const mdGenRes = pregate(mdGenRepo, ['--stage', 'tests', '--explain']);
    expect(mdGenRes.status).toBe(EXIT.fail);
    expect(mdGenRes.out).toContain('test/index.test.js ← generated/catalog.json (literal) [generated by catalog]');
    expect(mdGenRes.out).not.toContain('docs-only:');
    expect(mdGenRes.out).toMatch(/^tests {6}lanes {5}fail /m);

    // 4. Control: renaming an ordinary unreferenced docs file stays docs/no-tests
    const control = makeGenRepo();
    control.git('mv', 'docs/guide.md', 'docs/manual.md');
    control.git('commit', '-qm', 'rename guide');
    const ctrlRes = pregate(control, ['--stage', 'tests', '--explain']);
    expect(ctrlRes.status).toBe(EXIT.ok);
    expect(ctrlRes.out).toMatch(/^tests {6}lanes {5}pass /m);
    expect(ctrlRes.out).toContain('docs/no-tests (empty lane): docs/guide.md docs/manual.md');
  }, 60_000);

  test('trust boundary: without --allow-repo-commands the pin-file commands and the runner do not run; regen and lanes are incomplete, never pass', () => {
    const repo = fixture();
    commit(repo, { 'src/version.js': "module.exports = { VERSION: '1.1.0' };\n", 'lib/util.js': "exports.add = (a, b) => a + b + 0;\n" });
    const r = runBin(repo, 'gstack-pregate', ['--base', 'main']);
    expect(r.status).toBe(EXIT.fail);
    expect(r.out).toMatch(/^preflight {2}regen {5}incomplete .*repo commands not executed \(pass --allow-repo-commands\).*\(REPO_COMMANDS_NOT_ALLOWED\)/m);
    expect(r.out).toContain('regen: COMMAND: digest="node gen.js"');
    expect(r.out).toMatch(/^tests {6}lanes {5}incomplete .*1 local test file\(s\) selected but not run/m);
    expect(r.out).toContain('GSTACK_RESULT: skill=pregate status=incomplete');
    expect(fs.readFileSync(path.join(repo.work, 'generated/digest.md'), 'utf8')).toBe('# digest v1.0.0\n');
    expect(runBin(repo, 'gstack-pregate', ['--base', 'main', '--policy-from', 'head']).status).toBe(EXIT.refused);
    const gone = runBin(repo, 'gstack-pregate', ['--base', 'nope']);
    expect(gone.status).toBe(EXIT.refused);
    expect(gone.err).toContain('(POLICY_SOURCE_UNAVAILABLE)');
  });

  test('a working-tree change during a check makes it incomplete (the fingerprint moved), and --json carries the file', () => {
    const repo = fixture({ pregate: { ...BASE_PREGATE, runner: 'echo touched >> lib/util.js && node --test {files}' } });
    commit(repo, { 'lib/util.js': "exports.add = (a, b) => a + b + 0;\n" });
    const r = pregate(repo, ['--stage', 'tests', '--json']);
    expect(r.status).toBe(EXIT.fail);
    const parsed = JSON.parse(r.out);
    const lanes = parsed.checks.find((c: any) => c.id === 'lanes');
    expect(lanes.status).toBe('incomplete');
    expect(lanes.detail).toContain('working tree changed during the check');
    expect(lanes.code).toBe('PREGATE_INCOMPLETE');
    expect(parsed.ok).toBe(false);
  });

  test('lanes prints the lane list with platform tiers; validate and init cover the working-tree config', () => {
    const repo = fixture();
    const l = runBin(repo, 'gstack-pregate', ['lanes']);
    expect(l.out).toContain('free-tests.yml/unit: tier=unit platform=linux runs-on=ubuntu-24.04 tests=yes (.github/workflows/free-tests.yml:4)');
    expect(l.out).toContain('windows.yml/windows-shard: tier=platform platform=windows runs-on=windows-latest tests=yes matrix="${{ fromJSON(needs.windows-plan.outputs.matrix) }}"');
    expect(l.out).toMatch(/^LANES: 3 jobs; tests 2; platform 1$/m);
    expect(runBin(repo, 'gstack-pregate', ['validate']).out).toContain('PREGATE_CONFIG_VALID: .gstack/pregate.json');
    write(repo.work, '.gstack/pregate.json', '{"warn": ["secrets"]}\n');
    const v = runBin(repo, 'gstack-pregate', ['validate']);
    expect(v.status).toBe(EXIT.fail);
    expect(v.err).toContain('secrets cannot be downgraded to warn');
    expect(runBin(repo, 'gstack-pregate', ['init']).status).toBe(EXIT.refused);
    fs.rmSync(path.join(repo.work, '.gstack/pregate.json'));
    expect(runBin(repo, 'gstack-pregate', ['init']).out).toContain('PREGATE_CONFIG_WRITTEN');
    expect(runBin(repo, 'gstack-pregate', ['validate']).status).toBe(EXIT.ok);
  });
});

describe('nested JS packages run their own runner from their own directory', () => {
  const APP = {
    'app/package.json': JSON.stringify({ name: 'app', scripts: { test: 'vitest run' }, devDependencies: { vitest: '^3.2.0' } }) + '\n',
    'app/pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    'app/src/sum.ts': 'export const sum = (a: number, b: number) => a + b;\n',
    'app/src/sum.test.ts': "import { expect, test } from 'vitest';\nimport { sum } from './sum';\ntest('sum', () => expect(sum(1, 2)).toBe(3));\n",
  };
  /**
   * A `pnpm` (and `yarn`) on PATH that reports its cwd and argv and prints a vitest summary for the files it is given.
   * The lane puts its Bun's directory first on PATH, and that directory can hold a real pnpm (/usr/local/bin), which
   * would install from the network; the lane's bash puts the shim first again through BASH_ENV.
   */
  const pmShim = (repo: FixtureRepo): { PATH: string; BASH_ENV: string } => {
    const dir = path.join(repo.root, 'shim');
    fs.mkdirSync(dir, { recursive: true });
    for (const tool of ['pnpm', 'yarn']) fs.writeFileSync(path.join(dir, tool), '#!/usr/bin/env bash\necho "ran in $(basename "$PWD"): $*"\necho " Test Files  1 passed (1)"\necho "      Tests  3 passed (3)"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'path.sh'), `PATH='${dir}':"$PATH"\n`);
    return { PATH: `${dir}:${process.env.PATH ?? ''}`, BASH_ENV: path.join(dir, 'path.sh') };
  };
  const ctxFor = (repo: FixtureRepo, env: Record<string, string>) => ({ repoRoot: repo.work, config: DEFAULT_CONFIG, env }) as unknown as PregateContext;

  // Value: protects=a test owned by a nested package that declares vitest runs from that package with its lockfile's package manager
  //   and package-relative paths, while root-owned tests keep the root runner; fails_when=the root package.json alone decides again
  //   (the reported `bun test` from the repo root: vi.stubGlobal missing); why_new=only root package.json detection was tested;
  //   seam=none; no_claim=the runners themselves (plan only)
  test('a nested vitest package plans its own group with the lockfile\'s package manager; root tests keep the root runner', () => {
    const repo = fixture({ pregate: null, baseFiles: APP });
    const ctx = ctxFor(repo, pmShim(repo));
    expect(planRuns(ctx, ['app/src/sum.test.ts', 'test/util.test.js'])).toEqual({ groups: [
      { runner: 'node --test {files}', cwd: '', files: ['test/util.test.js'] },
      { runner: 'pnpm exec vitest run {files}', cwd: 'app', files: ['src/sum.test.ts'] },
    ], unclaimed: [], missing: [], noPubspec: [] });
    // The lockfile is found walking up, and a packageManager field outranks it.
    fs.rmSync(path.join(repo.work, 'app/pnpm-lock.yaml'));
    write(repo.work, 'yarn.lock', '# yarn lockfile v1\n');
    expect(planRuns(ctx, ['app/src/sum.test.ts']).groups).toEqual([{ runner: 'yarn vitest run {files}', cwd: 'app', files: ['src/sum.test.ts'] }]);
    write(repo.work, 'app/package.json', JSON.stringify({ name: 'app', packageManager: 'pnpm@9.15.0', devDependencies: { jest: '^29.0.0' } }) + '\n');
    expect(planRuns(ctx, ['app/src/sum.test.ts']).groups).toEqual([{ runner: 'pnpm exec jest {files}', cwd: 'app', files: ['src/sum.test.ts'] }]);
    // Value: protects=a package manager missing from PATH is incomplete naming it, never exit 127 judged as a test failure;
    //   fails_when=the PATH check is dropped; why_new=new detection path; seam=none; no_claim=a real pnpm install
    expect(planRuns(ctxFor(repo, { PATH: path.join(repo.root, 'empty-path') }), ['app/src/sum.test.ts'])).toEqual({ groups: [], unclaimed: ['app/src/sum.test.ts'], missing: ['pnpm'], noPubspec: [] });
    fs.rmSync(path.join(repo.work, 'yarn.lock'));
    write(repo.work, 'app/package.json', JSON.stringify({ name: 'app', devDependencies: { vitest: '^3.2.0' } }) + '\n');
    expect(planRuns(ctx, ['app/src/sum.test.ts']).groups).toEqual([{ runner: 'npx vitest run {files}', cwd: 'app', files: ['src/sum.test.ts'] }]);
  });

  /** `env` with a `python3` first on PATH whose `-c` probe exits `probeExit` (0: pytest importable, 3: not). */
  const withPython = (repo: FixtureRepo, env: { PATH: string; BASH_ENV: string }, probeExit: number) => {
    const dir = path.join(repo.root, `py-${probeExit}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'python3'), `#!/bin/sh\n[ "$1" = "-c" ] && exit ${probeExit}\nexit 3\n`, { mode: 0o755 });
    return { ...env, PATH: `${dir}:${env.PATH}` };
  };

  // Value: protects=root-owned tests in two languages each get their language's runner instead of the whole lane going incomplete, and a
  //   language whose runner this machine lacks is named while the other still runs; fails_when=detection again needs one language
  //   across every root file (#3600: `.mjs` + `.py` was PREGATE_INCOMPLETE asking for one `runner` for both); why_new=only
  //   single-language root selections were tested; seam=none; no_claim=the runners themselves (plan only)
  test('root tests in two languages plan one group per language; a file no runner claims stays unclaimed', () => {
    const repo = fixture({ pregate: null, baseFiles: APP });
    const ctx = ctxFor(repo, withPython(repo, pmShim(repo), 0));
    const mixed = ['scripts/doku-gate.test.mjs', 'scripts/test_assets.py', 'scripts/version-gate.test.mjs'];
    expect(planRuns(ctx, mixed)).toEqual({ groups: [
      { runner: 'node --test {files}', cwd: '', files: ['scripts/doku-gate.test.mjs', 'scripts/version-gate.test.mjs'] },
      { runner: 'python3 -m pytest {files}', cwd: '', files: ['scripts/test_assets.py'] },
    ], unclaimed: [], missing: [], noPubspec: [] });
    expect(planRuns(ctx, ['scripts/doku-gate.test.mjs', 'test/run.bats'])).toEqual({ groups: [
      { runner: 'node --test {files}', cwd: '', files: ['scripts/doku-gate.test.mjs'] },
    ], unclaimed: ['test/run.bats'], missing: [], noPubspec: [] });
    expect(planRuns(ctxFor(repo, withPython(repo, pmShim(repo), 3)), mixed)).toEqual({ groups: [
      { runner: 'node --test {files}', cwd: '', files: ['scripts/doku-gate.test.mjs', 'scripts/version-gate.test.mjs'] },
    ], unclaimed: ['scripts/test_assets.py'], missing: ['pytest'], noPubspec: [] });
  });

  // Value: protects=a repo-wide bun or vitest claims only JS/TS files, so a root `.py` test beside them gets pytest instead of being handed to
  //   the JS runner; fails_when=bun.lock or a vitest dependency again takes every extension; why_new=the split was only tested with no
  //   repo runner; seam=none; no_claim=the runners themselves (plan only)
  test('a repo-wide bun or vitest runner claims JS/TS only; a root .py test beside it gets pytest; parts with one runner run together', () => {
    const repo = fixture({ pregate: null, baseFiles: APP });
    const ctx = ctxFor(repo, withPython(repo, pmShim(repo), 0));
    write(repo.work, 'package.json', JSON.stringify({ name: 'fixture', devDependencies: { vitest: '^3.2.0' } }) + '\n');
    expect(planRuns(ctx, ['test/a.test.ts', 'scripts/b.test.mjs', 'scripts/test_c.py', 'test/run.bats'])).toEqual({ groups: [
      { runner: 'npx vitest run {files}', cwd: '', files: ['test/a.test.ts', 'scripts/b.test.mjs'] },
      { runner: 'python3 -m pytest {files}', cwd: '', files: ['scripts/test_c.py'] },
    ], unclaimed: ['test/run.bats'], missing: [], noPubspec: [] });
    expect(planRuns(ctx, ['test/a.test.ts', 'scripts/b.test.mjs']).groups).toEqual([{ runner: 'npx vitest run {files}', cwd: '', files: ['test/a.test.ts', 'scripts/b.test.mjs'] }]);
    write(repo.work, 'bun.lock', '');
    expect(planRuns(ctx, ['test/a.test.ts', 'scripts/test_c.py']).groups).toEqual([
      { runner: 'bun test {files}', cwd: '', files: ['test/a.test.ts'] },
      { runner: 'python3 -m pytest {files}', cwd: '', files: ['scripts/test_c.py'] },
    ]);
  });

  // Value: protects=a Playwright spec in a repo whose unit runner is vitest runs through `playwright test`, never vitest (which finds
  //   no test files and exits 1 on a diff that touches only specs); fails_when=the repo-wide runner takes every JS/TS test again (#3629);
  //   why_new=no detection knew Playwright; seam=none; no_claim=a real Playwright run (plan only)
  test('a spec importing @playwright/test runs through playwright test from its package; the other tests keep their runner', () => {
    const repo = fixture({ pregate: null, baseFiles: APP });
    const ctx = ctxFor(repo, pmShim(repo));
    write(repo.work, 'package.json', JSON.stringify({ name: 'fixture', devDependencies: { vitest: '^3.2.0', '@playwright/test': '^1.48.0' } }) + '\n');
    write(repo.work, 'tests/e2e/home.spec.ts', "import { expect, test } from '@playwright/test';\ntest('home', async ({ page }) => expect(page).toBeTruthy());\n");
    write(repo.work, 'app/e2e/app.spec.ts', "import {\n  test, // the runner's fixture\n  /* it's */ expect,\n} from \"@playwright/test\";\ntest('app', () => {});\n");
    write(repo.work, 'tests/e2e/tight.spec.ts', "import{test}from'@playwright/test';\ntest('tight', () => {});\n");
    write(repo.work, 'test/pad.test.js', 'import' + ' '.repeat(5_000) + '\n');
    write(repo.work, 'test/util.test.js', "import { test } from 'vitest';\nimport type { Page } from '@playwright/test';\nimport type {\n  Locator,\n} from '@playwright/test';\nimport { type BrowserContext } from '@playwright/test';\nconst spec = \"import { test } from '@playwright/test';\";\ntest('fixture text and type imports only', () => {});\n");
    expect(planRuns(ctx, ['tests/e2e/home.spec.ts', 'tests/e2e/tight.spec.ts', 'test/util.test.js', 'test/pad.test.js', 'app/src/sum.test.ts', 'app/e2e/app.spec.ts'])).toEqual({ groups: [
      { runner: 'npx vitest run {files}', cwd: '', files: ['test/util.test.js', 'test/pad.test.js'] },
      { runner: 'pnpm exec vitest run {files}', cwd: 'app', files: ['src/sum.test.ts'] },
      { runner: 'npx playwright test --reporter=list {files}', cwd: '', files: ['tests/e2e/home.spec.ts', 'tests/e2e/tight.spec.ts'] },
      { runner: 'pnpm exec playwright test --reporter=list {files}', cwd: 'app', files: ['e2e/app.spec.ts'] },
    ], unclaimed: [], missing: [], noPubspec: [] });
    // A declared runner still takes every file, Playwright specs included.
    const declared = { ...ctx, config: { ...DEFAULT_CONFIG, runner: 'bun test {files}' } } as PregateContext;
    expect(planRuns(declared, ['tests/e2e/home.spec.ts']).groups).toEqual([{ runner: 'bun test {files}', cwd: '', files: ['tests/e2e/home.spec.ts'] }]);
    // A package manager missing from PATH leaves the spec unclaimed naming it.
    expect(planRuns(ctxFor(repo, { PATH: path.join(repo.root, 'empty-path') }), ['app/e2e/app.spec.ts'])).toEqual({ groups: [], unclaimed: ['app/e2e/app.spec.ts'], missing: ['pnpm'], noPubspec: [] });
  });


  // Value: protects=a spec that takes `test` from a local fixtures module built on @playwright/test (Playwright's documented fixtures pattern),
  //   directly, aliased, through a re-export or an index module, or through a .js specifier naming a .ts source, runs through `playwright test`,
  //   an `export *` barrel or a mergeTests module, while a unit test that imports some other Playwright-based helper, or takes `test` from a vitest fixture that
  //   uses Playwright's request API, keeps its runner and a module outside the repo (`../../x` or `../..`) is never followed;
  //   fails_when=only a direct @playwright/test import marks a spec again (#4347: the spec went to vitest, which found no test files);
  //   why_new=no case covered fixtures modules; seam=none; no_claim=a real Playwright run (plan only)
  test('a spec taking test from a local Playwright fixtures module runs through playwright test; other helpers keep the unit runner (#4347)', () => {
    const repo = fixture({ pregate: null, baseFiles: APP });
    const ctx = ctxFor(repo, pmShim(repo));
    write(repo.work, 'package.json', JSON.stringify({ name: 'fixture', devDependencies: { vitest: '^3.2.0', '@playwright/test': '^1.48.0' } }) + '\n');
    write(repo.work, 'e2e/base.ts', "import { test as base } from '@playwright/test';\nexport const test = base.extend({});\nexport { expect } from '@playwright/test';\n");
    write(repo.work, 'e2e/fixtures/index.ts', "export { test, expect } from '../base';\n");
    write(repo.work, 'e2e/direct.spec.ts', "import { expect, test } from './base';\ntest('direct', async ({ page }) => expect(page).toBeTruthy());\n");
    write(repo.work, 'e2e/aliased.spec.ts', "import {\n  test as it,\n  expect,\n} from './fixtures';\nit('aliased', () => {});\n");
    write(repo.work, 'e2e/js-specifier.spec.ts', "import { test } from './base.js';\ntest('js', () => {});\n");
    write(repo.work, 'test/helper.ts', "import { chromium } from '@playwright/test';\nexport const launch = () => chromium;\nexport const test = 1;\n");
    write(repo.work, 'test/unit.test.ts', "import { expect, test } from 'vitest';\nimport { launch } from './helper';\ntest('unit', () => expect(launch).toBeTruthy());\n");
    write(repo.work, 'test/outside.test.ts', "import { test } from '../../outside/base';\ntest('outside', () => {});\n");
    write(repo.work, 'e2e/barrel/index.ts', "export * from '../base';\n");
    write(repo.work, 'e2e/star.spec.ts', "import { test } from './barrel';\ntest('star', () => {});\n");
    write(repo.work, 'test/api-fixture.ts', "import { test as base } from 'vitest';\nimport { request } from '@playwright/test';\nexport const test = base.extend({ api: async ({}, use) => use(await request.newContext()) });\n");
    write(repo.work, 'test/api.test.ts', "import { test } from './api-fixture';\ntest('api', () => {});\n");
    write(repo.work, 'e2e/merged.ts', "import { mergeTests } from '@playwright/test';\nimport { test as dbTest } from 'database-test-utils';\nexport const test = mergeTests(dbTest);\n");
    write(repo.work, 'e2e/merged.spec.ts', "import { test } from './merged';\ntest('m', () => {});\n");
    write(repo.work, '../index.ts', "import { test as base } from '@playwright/test';\nexport const test = base;\n");
    write(repo.work, 'test/up.test.ts', "import { test } from '../..';\ntest('up', () => {});\n");
    const plan = planRuns(ctx, ['e2e/direct.spec.ts', 'e2e/aliased.spec.ts', 'e2e/js-specifier.spec.ts', 'e2e/star.spec.ts', 'e2e/merged.spec.ts', 'test/unit.test.ts', 'test/outside.test.ts', 'test/api.test.ts', 'test/up.test.ts']);
    expect(plan.groups).toEqual([
      { runner: 'npx vitest run {files}', cwd: '', files: ['test/unit.test.ts', 'test/outside.test.ts', 'test/api.test.ts', 'test/up.test.ts'] },
      { runner: 'npx playwright test --reporter=list {files}', cwd: '', files: ['e2e/direct.spec.ts', 'e2e/aliased.spec.ts', 'e2e/js-specifier.spec.ts', 'e2e/star.spec.ts', 'e2e/merged.spec.ts'] },
    ]);
  });

  // Value: protects=a JS test that loads node:test runs through `node --test`, never the repo's vitest (which finds no suite in it and fails
  //   the lane, stopping /ship's finish on every PR that selects one); fails_when=the repo-wide runner takes node:test files again (#4586);
  //   why_new=no detection looked at node:test imports; seam=none; no_claim=a real node or vitest run (plan only)
  test('a JS test importing node:test runs through node --test even when the repo declares vitest; vitest tests keep vitest', () => {
    const repo = fixture({ pregate: null, baseFiles: APP });
    const ctx = ctxFor(repo, pmShim(repo));
    write(repo.work, 'package.json', JSON.stringify({ name: 'monorepo', private: true, devDependencies: { vitest: '^4.1.0' } }) + '\n');
    write(repo.work, 'scripts/release-notes.test.mjs', "import { describe, it } from \"node:test\";\nimport assert from 'node:assert/strict';\nit('formats', () => assert.ok(true));\n");
    write(repo.work, 'scripts/bare.test.js', "import 'node:test';\n");
    write(repo.work, 'scripts/legacy.test.cjs', "const assert = require('node:assert');\nconst { test } = require( 'node:test' );\ntest('legacy', () => assert.ok(true));\n");
    write(repo.work, 'app/scripts/check.test.mjs', "import test from 'node:test';\ntest('nested', () => {});\n");
    write(repo.work, 'test/a.test.ts', "import { expect, test } from 'vitest';\nimport { test as nodeTest } from 'node:test';\ntest('ts stays', () => expect(1).toBe(1));\n");
    write(repo.work, 'test/fixture-text.test.js', "import { test } from 'vitest';\n// import { test } from 'node:test';\nconst sample = \"const { test } = require('node:test');\";\ntest('mentions node:test only in text', () => {});\n");
    const files = ['test/a.test.ts', 'scripts/release-notes.test.mjs', 'test/fixture-text.test.js', 'scripts/bare.test.js', 'scripts/legacy.test.cjs', 'app/src/sum.test.ts', 'app/scripts/check.test.mjs'];
    expect(planRuns(ctx, files)).toEqual({ groups: [
      { runner: 'npx vitest run {files}', cwd: '', files: ['test/a.test.ts', 'test/fixture-text.test.js'] },
      { runner: 'node --test {files}', cwd: '', files: ['scripts/release-notes.test.mjs', 'scripts/bare.test.js', 'scripts/legacy.test.cjs', 'app/scripts/check.test.mjs'] },
      { runner: 'pnpm exec vitest run {files}', cwd: 'app', files: ['src/sum.test.ts'] },
    ], unclaimed: [], missing: [], noPubspec: [] });
    expect(planRuns(ctx, ['test/fixture-text.test.js']).groups).toEqual([{ runner: 'npx vitest run {files}', cwd: '', files: ['test/fixture-text.test.js'] }]);
    write(repo.work, 'test/mixed.test.js', "import { test } from 'vitest';\nimport { mock } from 'node:test';\ntest('vitest owns it', () => {});\n");
    write(repo.work, 'test/jest-mixed.test.cjs', "const { test } = require('@jest/globals');\nconst { mock } = require('node:test');\ntest('jest owns it', () => {});\n");
    expect(planRuns(ctx, ['test/mixed.test.js', 'test/jest-mixed.test.cjs']).groups).toEqual([{ runner: 'npx vitest run {files}', cwd: '', files: ['test/mixed.test.js', 'test/jest-mixed.test.cjs'] }]);
    write(repo.work, 'scripts/gen.test.mjs', "import { test } from 'node:test';\nconst generated = `\nimport { test } from 'vitest';\ntest('generated', () => {});\n`;\ntest('writes a vitest file', () => generated.includes('vitest'));\n");
    expect(planRuns(ctx, ['scripts/gen.test.mjs']).groups).toEqual([{ runner: 'node --test {files}', cwd: '', files: ['scripts/gen.test.mjs'] }]);
    const declared = { ...ctx, config: { ...DEFAULT_CONFIG, runner: 'npx vitest run {files}' } } as PregateContext;
    expect(planRuns(declared, ['scripts/release-notes.test.mjs']).groups).toEqual([{ runner: 'npx vitest run {files}', cwd: '', files: ['scripts/release-notes.test.mjs'] }]);
  });

  // Value: protects=repos where root detection works today are unchanged: a nested package that declares no test runner stays with the
  //   root runner from the root, a root vitest stays `npx vitest run` from the root, and a declared runner takes every file;
  //   fails_when=every nested package.json splits a group or the root command changes; why_new=negative controls for the new
  //   nested detection; seam=none; no_claim=the runners themselves (plan only)
  test('negative controls: a nested package without a test runner, a root vitest repo and a declared runner keep today\'s plan', () => {
    const repo = fixture({ pregate: null, baseFiles: { ...APP, 'app/package.json': JSON.stringify({ name: 'app', scripts: { build: 'tsc' } }) + '\n' } });
    const ctx = ctxFor(repo, pmShim(repo));
    write(repo.work, 'bun.lock', '{}\n');
    expect(planRuns(ctx, ['app/src/sum.test.ts', 'test/util.test.js']).groups).toEqual([{ runner: 'bun test {files}', cwd: '', files: ['app/src/sum.test.ts', 'test/util.test.js'] }]);
    fs.rmSync(path.join(repo.work, 'bun.lock'));
    write(repo.work, 'package.json', JSON.stringify({ name: 'fixture', devDependencies: { vitest: '^3.2.0' } }) + '\n');
    write(repo.work, 'pnpm-lock.yaml', "lockfileVersion: '9.0'\n");
    expect(planRuns(ctx, ['app/src/sum.test.ts', 'test/util.test.js']).groups).toEqual([
      { runner: 'npx vitest run {files}', cwd: '', files: ['app/src/sum.test.ts'] },
      { runner: 'node --test {files}', cwd: '', files: ['test/util.test.js'] },
    ]);
    const declared = { ...ctx, config: { ...DEFAULT_CONFIG, runner: 'bun test {files}' } } as PregateContext;
    write(repo.work, 'app/package.json', APP['app/package.json']);
    expect(planRuns(declared, ['app/src/sum.test.ts']).groups).toEqual([{ runner: 'bun test {files}', cwd: '', files: ['app/src/sum.test.ts'] }]);
  });

  // Value: protects=the reported case end to end: a touched source file in a nested pnpm+vitest package runs `pnpm exec vitest run`
  //   in that package with the package-relative path and passes on vitest's summary; fails_when=the lane runs from the repo root or
  //   with the root runner; why_new=no nested package run existed; seam=none; no_claim=a real pnpm or vitest (PATH shim)
  test('a touched file in a nested pnpm+vitest package runs vitest there', () => {
    const repo = fixture({ pregate: null, baseFiles: APP });
    // No workflows, so the Windows lane's unknown matrix cannot turn the selection into a requires-remote obligation.
    commit(repo, { '.github/workflows/free-tests.yml': null, '.github/workflows/windows.yml': null }, 'no workflows');
    repo.git('push', '-q', 'origin', 'HEAD:main');
    repo.git('fetch', '-q', 'origin');
    commit(repo, { 'app/src/sum.ts': 'export const sum = (a: number, b: number) => b + a;\n' });
    const r = runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', '--stage', 'tests', '--only', 'lanes'], pmShim(repo));
    expect(r.out).toMatch(/^tests {6}lanes {5}pass .*3 tests ran in 1 file\(s\), exit 0/m);
    expect(r.out).toContain("ran: (cd 'app' && pnpm exec vitest run 'src/sum.test.ts')");
    expect(fs.readFileSync(/log: (\S+)/.exec(r.out)![1]!, 'utf8')).toContain('ran in app: exec vitest run src/sum.test.ts');
    expect(r.status).toBe(EXIT.ok);
  }, 60_000);
});

describe('a declared runner gets only the files its tool runs', () => {
  const BUN_APP = {
    'lib/sum.ts': 'export const sum = (a: number, b: number) => a + b;\n',
    'test/sum.test.ts': "import { expect, test } from 'bun:test';\nimport { sum } from '../lib/sum';\ntest('sum', () => expect(sum(1, 2)).toBe(3));\n",
    'tests/real-outcome/agent_test.py': "import subprocess\n\ndef test_agent():\n    assert 'lib/sum.ts'\n",
  };
  const ctxWith = (repo: FixtureRepo, runner: string) => ({ repoRoot: repo.work, config: { ...DEFAULT_CONFIG, runner }, env: process.env }) as unknown as PregateContext;

  // Value: protects=a declared JS runner never receives a Python test (bun exits 1 on "filters did not match any test files", so the
  //   lane went PREGATE_LANE_FAILED on gstack-evals #196 and #200), and the files it cannot run are named, not counted as covered;
  //   fails_when=a declared runner takes every selected file again; why_new=only detected runners split by language; seam=none;
  //   no_claim=a Python lane (pytest never runs under a declared JS runner)
  test('a declared bun runner plans JS/TS only and names the dropped .py files; pytest takes .py only; an unknown tool takes every file', () => {
    const repo = fixture({ baseFiles: BUN_APP });
    const files = ['test/sum.test.ts', 'test/resize_test.py', 'tests/real-outcome/agent_test.py'];
    expect(planRuns(ctxWith(repo, 'bun test --timeout=30000 {files}'), files)).toEqual({ groups: [{ runner: 'bun test --timeout=30000 {files}', cwd: '', files: ['test/sum.test.ts'] }], unclaimed: [], missing: [], noPubspec: [], dropped: ['test/resize_test.py', 'tests/real-outcome/agent_test.py'] });
    expect(planRuns(ctxWith(repo, 'python3 -m pytest {files}'), files).groups).toEqual([{ runner: 'python3 -m pytest {files}', cwd: '', files: ['test/resize_test.py', 'tests/real-outcome/agent_test.py'] }]);
    expect(planRuns(ctxWith(repo, 'bash scripts/run-tests.sh {files}'), files)).toEqual({ groups: [{ runner: 'bash scripts/run-tests.sh {files}', cwd: '', files }], unclaimed: [], missing: [], noPubspec: [] });
    expect(planRuns(ctxWith(repo, 'tests/node/run.sh {files}'), files).groups[0]!.files).toEqual(files);
    expect(planRuns(ctxWith(repo, 'node scripts/run-tests.js {files}'), files).groups[0]!.files).toEqual(files);
    expect(planRuns(ctxWith(repo, 'python3 scripts/run-tests.py {files}'), files).groups[0]!.files).toEqual(files);
    expect(planRuns(ctxWith(repo, 'node --test {files}'), files).dropped).toEqual(['test/resize_test.py', 'tests/real-outcome/agent_test.py']);
    expect(planRuns(ctxWith(repo, 'bun test {files} && python3 -m pytest {files}'), files).dropped).toBeUndefined();
    expect(planRuns(ctxWith(repo, './node_modules/.bin/jest {files}'), files).dropped).toEqual(['test/resize_test.py', 'tests/real-outcome/agent_test.py']);
    expect(planRuns(ctxWith(repo, 'bun test {files}'), ['test/resize_test.py'])).toEqual({ groups: [], unclaimed: [], missing: [], noPubspec: [], dropped: ['test/resize_test.py'] });
  });

  // Value: protects=the reported runs end to end under a set `bun test {files}` runner: beside a TS test, a changed *_test.py and a .py
  //   test selected by a literal match are no longer handed to bun (which skips them silently, so the lane counted 3 files for 1 run),
  //   and a .py-only selection no longer runs bun at all (bun exits 1 when no file is a bun test: PREGATE_LANE_FAILED, gstack-evals
  //   #196 and #200); both name the .py files; fails_when=bun is handed a .py file again; why_new=no fixture declared a JS runner beside
  //   Python tests; seam=none; no_claim=TS tests that spawn python3 count as coverage of the .py files (they do not)
  test('a set bun runner with a changed *_test.py and a literal-match .py runs bun without any .py file', () => {
    const repoWith = (files: Record<string, string>) => {
      const repo = fixture({ pregate: { ...BASE_PREGATE, runner: 'bun test {files}' }, baseFiles: BUN_APP });
      commit(repo, { '.github/workflows/free-tests.yml': null, '.github/workflows/windows.yml': null }, 'no workflows');
      repo.git('push', '-q', 'origin', 'HEAD:main');
      repo.git('fetch', '-q', 'origin');
      commit(repo, files);
      return pregate(repo, ['--stage', 'tests', '--only', 'lanes']);
    };
    const mixed = repoWith({ 'lib/sum.ts': 'export const sum = (a: number, b: number) => b + a;\n', 'test/resize_test.py': 'def test_resize():\n    assert True\n' });
    const ran = /^\s*lanes: ran: .*$/m.exec(mixed.out)?.[0] ?? '';
    expect(ran).toContain('test/sum.test.ts');
    expect(ran).not.toContain('.py');
    expect(mixed.out).toMatch(/^tests {6}lanes {5}pass .*1 tests ran in 1 file\(s\), exit 0; 2 selected file\(s\) the declared runner cannot run \(not run, not counted as covered\): test\/resize_test\.py tests\/real-outcome\/agent_test\.py/m);
    expect(mixed.status).toBe(EXIT.ok);
    const pyOnly = repoWith({ 'test/resize_test.py': 'def test_resize():\n    assert True\n' });
    expect(pyOnly.out).not.toMatch(/lanes: ran: /);
    expect(pyOnly.out).toMatch(/^tests {6}lanes {5}pass .*no selected file is one the declared runner can run; 1 selected file\(s\) the declared runner cannot run \(not run, not counted as covered\): test\/resize_test\.py/m);
    expect(pyOnly.status).toBe(EXIT.ok);
  }, 60_000);
});

describe('Ember-style -test files (#5377)', () => {
  const ctxFor = (repo: FixtureRepo, runner: string | null = null, env: Record<string, string> = process.env as Record<string, string>) =>
    ({ repoRoot: repo.work, config: { ...DEFAULT_CONFIG, runner }, env }) as unknown as PregateContext;

  // Value: protects=Ember tests under test/ or tests/ (including .gjs/.gts) are recognized while app code, helpers,
  //   non-JS extensions, sibling directories like contest/, and empty-stem -test.js stay excluded;
  //   fails_when=TEST_FILE_RE drops Ember -test.* files or over-matches non-test paths; why_new=independent red/green + negative controls;
  //   seam=none; no_claim=none
  test('isTestFile matches *-test.{js,ts,jsx,tsx,mjs,cjs,mts,cts,gjs,gts} only under test/ or tests/', () => {
    for (const f of [
      'tests/integration/components/foo-test.js',
      'tests/unit/a-test.ts',
      'tests/unit/a-test.jsx',
      'tests/unit/a-test.tsx',
      'tests/a-test.gjs',
      'test/a-test.gts',
      'pkg/tests/a-test.mjs',
      'pkg/test/a-test.cjs',
      'tests/a-test.mts',
      'tests/a-test.cts',
    ]) expect(isTestFile(f)).toBe(true);
    for (const f of [
      'app/components/speed-test.js',
      'tests/test-helper.js',
      'tests/foo-test.json',
      'contest/a-test.js',
      'my-tests/a-test.js',
      'foo-test.js',
      'tests/-test.js',
      'tests/dir/-test.js',
      'tests/foo-test.js.bak',
      'tests/foo-testing.js',
    ]) expect(isTestFile(f)).toBe(false);
  });

  // Value: protects=real Ember JS/TS and Glimmer .gjs/.gts files (including class-body <template>, expression <template>,
  //   Handlebars @args/#each, and extensionless .gjs/.gts imports) build import edges so touching app code selects the test;
  //   fails_when=SOURCE_EXT/RESOLVE_EXT omit gjs/gts or Bun.Transpiler throws on <template> syntax; why_new=verifies actual discovery;
  //   seam=none; no_claim=none
  test('buildGraph and testsFor discover plain JS/TS and Glimmer .gjs/.gts Ember tests through imports', () => {
    const repo = fixture({
      pregate: null,
      baseFiles: {
        'app/components/foo.js': 'export default function foo() { return 1; }\n',
        'tests/integration/components/foo-test.js': "import foo from '../../../app/components/foo';\nexport { foo };\n",
        'app/utils/helper.js': 'export const helper = (v) => v;\n',
        'app/components/card.gjs': [
          "import Component from '@glimmer/component';",
          "import { helper } from '../utils/helper';",
          'export default class Card extends Component {',
          '  <template>',
          '    <div>{{helper @title}}</div>',
          '  </template>',
          '}',
          '',
        ].join('\n'),
        'tests/integration/components/card-test.gjs': [
          "import { module, test } from 'qunit';",
          "import Card from '../../../app/components/card';",
          "const literal = '<template>not a template</template>';",
          "module('Integration | Component | card', function () {",
          "  test('it renders', async function (assert) {",
          '    await render(<template>{{#each @items as |item|}}<Card @title={{item}} />{{/each}}</template>);',
          '    assert.ok(literal);',
          '  });',
          '});',
          '',
        ].join('\n'),
        'app/utils/format.ts': 'export const format = (s: string) => s.trim();\n',
        'app/utils/label.js': 'export const label = (s) => s.toUpperCase();\n',
        'app/components/pill.gjs': [
          "import { label } from '../utils/label';",
          'export /* template-only */ default <template><em>{{label @text}}</em></template>;',
          '',
        ].join('\n'),
        'tests/integration/components/pill-test.gjs': [
          "import { module, test } from 'qunit';",
          "import Pill from '../../../app/components/pill';",
          "module('Integration | Component | pill', function () {",
          "  test('it renders', async function () { await render(<template><Pill @text=\"hi\" /></template>); });",
          '});',
          '',
        ].join('\n'),
        'app/components/badge.gts': [
          "import type { TOC } from '@ember/component/template-only';",
          "import { format } from '../utils/format';",
          'export const Badge: TOC<{ Args: { label: string } }> = <template><span>{{format @label}}</span></template>;',
          '',
        ].join('\n'),
        'tests/integration/components/badge-test.gts': [
          "import { module, test } from 'qunit';",
          "import { Badge } from '../../../app/components/badge';",
          "module('Integration | Component | badge', function () {",
          "  test('it renders', async function () { await render(<template><Badge @label=\"ok\" /></template>); });",
          '});',
          '',
        ].join('\n'),
        'app/utils/quote.ts': 'export const quote = (s: string) => s;\n',
        'app/components/tricky.gts': [
          "import { quote } from '../utils/quote';",
          "const clean = (s: string) => s.replace(/'/g, '');",
          "const msg = `prefix ${`don't`} suffix`;",
          'const id = <T>(v: T): T => v;',
          'export const Tricky = <template>{{!-- <template shadowrootmode="open"> --}}<template shadowrootmode="open"><span>{{quote (id @text)}}</span></template></template>;',
          'export { clean, msg };',
          '',
        ].join('\n'),
        'tests/integration/components/tricky-test.gts': [
          "import { module, test } from 'qunit';",
          "import { Tricky } from '../../../app/components/tricky';",
          "module('Integration | Component | tricky', function () {",
          "  test('it renders', async function () { await render(<template><Tricky @text=\"hi\" /></template>); });",
          '});',
          '',
        ].join('\n'),
        'app/utils/accessor-dep.ts': 'export const dep = () => 42;\n',
        'app/components/accessor-comp.gts': [
          'import {',
          '  dep,',
          "} from '../utils/accessor-dep';",
          'export default class AccessorComp {',
          '  @tracked accessor count = dep();',
          '  <template><span>{{this.count}}</span></template>',
          '}',
          '',
        ].join('\n'),
        'tests/integration/components/accessor-comp-test.gts': [
          "import { module, test } from 'qunit';",
          "import AccessorComp from '../../../app/components/accessor-comp';",
          "module('Integration | Component | accessor-comp', function () {",
          "  test('it renders', async function () { await render(<template><AccessorComp /></template>); });",
          '});',
          '',
        ].join('\n'),
      },
    });
    const g = buildGraph(repo.work);
    expect(testsFor(g, 'tests/integration/components/foo-test.js').tests).toEqual(['tests/integration/components/foo-test.js']);
    expect(testsFor(g, 'app/components/foo.js').tests).toEqual(['tests/integration/components/foo-test.js']);
    expect(testsFor(g, 'app/components/card.gjs').tests).toEqual(['tests/integration/components/card-test.gjs']);
    expect(testsFor(g, 'app/utils/helper.js').tests).toEqual(['tests/integration/components/card-test.gjs']);
    expect(testsFor(g, 'app/components/pill.gjs').tests).toEqual(['tests/integration/components/pill-test.gjs']);
    expect(testsFor(g, 'app/utils/label.js').tests).toEqual(['tests/integration/components/pill-test.gjs']);
    expect(testsFor(g, 'app/components/badge.gts').tests).toEqual(['tests/integration/components/badge-test.gts']);
    expect(testsFor(g, 'app/utils/format.ts').tests).toEqual(['tests/integration/components/badge-test.gts']);
    expect(testsFor(g, 'app/components/tricky.gts').tests).toEqual(['tests/integration/components/tricky-test.gts']);
    expect(testsFor(g, 'app/utils/quote.ts').tests).toEqual(['tests/integration/components/tricky-test.gts']);
    expect(testsFor(g, 'app/components/accessor-comp.gts').tests).toEqual(['tests/integration/components/accessor-comp-test.gts']);
    expect(testsFor(g, 'app/utils/accessor-dep.ts').tests).toEqual(['tests/integration/components/accessor-comp-test.gts']);
    expect(isDocsEmptyLane('app/components/card.gjs')).toBe(false);
    expect(isDocsEmptyLane('app/components/badge.gts')).toBe(false);
  });

  // Value: protects=CI workflow jobs running ember test/exam and literal *-test.* paths are recognized as test lanes;
  //   fails_when=workflows.ts marks ember CI jobs runsTests=false or misses Ember test paths; why_new=workflow wiring check;
  //   seam=none; no_claim=none
  test('parseWorkflow recognizes ember test/exam commands and literal Ember test file paths', () => {
    const text = [
      'name: CI',
      'jobs:',
      '  ember:',
      '    runs-on: ubuntu-24.04',
      '    steps:',
      '      - run: npx ember test --filter=foo tests/integration/components/foo-test.js',
      '  exam:',
      '    runs-on: ubuntu-24.04',
      '    steps:',
      '      - run: npx ember exam tests/unit/bar-test.gts',
      '',
    ].join('\n');
    const lanes = parseWorkflow('ember.yml', text, 'linux');
    expect(lanes.map(l => [l.id, l.runsTests, l.testFiles])).toEqual([
      ['ember.yml/ember', true, ['tests/integration/components/foo-test.js']],
      ['ember.yml/exam', true, ['tests/unit/bar-test.gts']],
    ]);
  });

  // Value: protects=classic Ember (root or nested monorepo) and non-Ember Mocha repos using *-test.js never fall through to
  //   node --test or bun test (avoiding false PREGATE_LANE_FAILED crashes), while explicit config.runner, node:test, vitest/jest,
  //   and plain JS repos keep working; fails_when=detectRunner or planRuns dispatches Ember/Mocha tests to node --test or bun test;
  //   why_new=runner safety proof + negative controls; seam=none; no_claim=running real ember-cli or mocha binaries
  test('detectRunner and planRuns guard classic Ember and Mocha repos while preserving node:test, vitest, declared runners, and plain repos', () => {
    const ember = fixture({
      pregate: null,
      baseFiles: {
        'package.json': JSON.stringify({ name: 'my-ember-app', devDependencies: { 'ember-cli': '^5.12.0', 'ember-qunit': '^8.1.0' }, scripts: { test: 'ember test' } }) + '\n',
        'bun.lock': '# lock\n',
        'tests/integration/components/foo-test.js': "import { module, test } from 'qunit';\nmodule('foo');\n",
        'tests/unit/bar-test.ts': "import { module, test } from 'qunit';\nmodule('bar');\n",
        'tests/unit/card-test.gjs': "import { module, test } from 'qunit';\nmodule('card');\n",
        'scripts/build-test.mjs': "import test from 'node:test';\ntest('ok', () => {});\n",
      },
    });
    expect(detectRunner(ctxFor(ember), ['tests/integration/components/foo-test.js'])).toBeNull();
    expect(detectRunner(ctxFor(ember), ['tests/unit/bar-test.ts'])).toBeNull();
    expect(detectRunner(ctxFor(ember), ['tests/unit/card-test.gjs'])).toBeNull();
    expect(detectRunner(ctxFor(ember), ['scripts/build-test.mjs'])).toBe('node --test {files}');
    expect(planRuns(ctxFor(ember), ['tests/integration/components/foo-test.js', 'tests/unit/bar-test.ts', 'tests/unit/card-test.gjs', 'scripts/build-test.mjs'])).toEqual({
      groups: [{ runner: 'node --test {files}', cwd: '', files: ['scripts/build-test.mjs'] }],
      unclaimed: ['tests/integration/components/foo-test.js', 'tests/unit/bar-test.ts', 'tests/unit/card-test.gjs'],
      missing: [],
      noPubspec: [],
    });
    expect(planRuns(ctxFor(ember, 'npx ember test {files}'), ['tests/integration/components/foo-test.js', 'tests/unit/card-test.gjs'])).toEqual({
      groups: [{ runner: 'npx ember test {files}', cwd: '', files: ['tests/integration/components/foo-test.js', 'tests/unit/card-test.gjs'] }],
      unclaimed: [],
      missing: [],
      noPubspec: [],
    });
    expect(planRuns(ctxFor(ember, 'npx vitest run {files}'), ['tests/unit/card-test.gjs']).dropped).toBeUndefined();

    // Nested Ember monorepo package stays unclaimed instead of leaking to root bun test.
    const mono = fixture({
      pregate: null,
      baseFiles: {
        'bun.lock': '# root lock\n',
        'packages/web/package.json': JSON.stringify({ name: 'web', devDependencies: { 'ember-qunit': '^8.1.0' } }) + '\n',
        'packages/web/tests/integration/components/foo-test.js': "import { module } from 'qunit';\n",
        'test/root.test.ts': "import { test } from 'bun:test';\n",
      },
    });
    expect(planRuns(ctxFor(mono), ['packages/web/tests/integration/components/foo-test.js', 'test/root.test.ts'])).toEqual({
      groups: [{ runner: 'bun test {files}', cwd: '', files: ['test/root.test.ts'] }],
      unclaimed: ['packages/web/tests/integration/components/foo-test.js'],
      missing: [],
      noPubspec: [],
    });

    // Non-Ember Mocha repo using test/*-test.js stays unclaimed instead of falsely running node --test.
    const mocha = fixture({
      pregate: null,
      baseFiles: {
        'package.json': JSON.stringify({ name: 'legacy-mocha', devDependencies: { mocha: '^10.7.0' }, scripts: { test: 'mocha' } }) + '\n',
        'test/calc-test.js': "describe('calc', () => { it('adds', () => {}); });\n",
        'test/native-test.mjs': "import test from 'node:test';\ntest('native', () => {});\n",
      },
    });
    expect(detectRunner(ctxFor(mocha), ['test/calc-test.js'])).toBeNull();
    expect(planRuns(ctxFor(mocha), ['test/calc-test.js', 'test/native-test.mjs'])).toEqual({
      groups: [{ runner: 'node --test {files}', cwd: '', files: ['test/native-test.mjs'] }],
      unclaimed: ['test/calc-test.js'],
      missing: [],
      noPubspec: [],
    });
    expect(planRuns(ctxFor(mocha, 'npx mocha {files}'), ['test/calc-test.js']).groups).toEqual([
      { runner: 'npx mocha {files}', cwd: '', files: ['test/calc-test.js'] },
    ]);

    // Nested {"type":"module"} inside an unmanaged Ember package still stays unclaimed; nested vitest child stops unmanaged walk;
    // nested jest package does NOT claim .gjs/.gts files while still claiming .ts files.
    const nestedCases = fixture({
      pregate: null,
      baseFiles: {
        'bun.lock': '# root lock\n',
        'packages/web/package.json': JSON.stringify({ name: 'web', devDependencies: { 'ember-qunit': '^8.1.0' } }) + '\n',
        'packages/web/tests/package.json': JSON.stringify({ type: 'module' }) + '\n',
        'packages/web/tests/unit/foo-test.js': "import { module } from 'qunit';\n",
        'packages/web/vitest-child/package.json': JSON.stringify({ name: 'vitest-child', devDependencies: { vitest: '^3.2.0' } }) + '\n',
        'packages/web/vitest-child/tests/ok-test.gts': "import { test } from 'vitest';\n",
        'packages/legacy/package.json': JSON.stringify({ name: 'legacy', devDependencies: { jest: '^29.0.0' } }) + '\n',
        'packages/legacy/tests/unit-test.ts': "test('ok', () => {});\n",
        'packages/legacy/tests/card-test.gts': "import { module } from 'qunit';\n",
      },
    });
    const nestedPlan = planRuns(ctxFor(nestedCases), [
      'packages/web/tests/unit/foo-test.js',
      'packages/web/vitest-child/tests/ok-test.gts',
      'packages/legacy/tests/unit-test.ts',
      'packages/legacy/tests/card-test.gts',
    ]);
    expect(nestedPlan.unclaimed).toEqual(['packages/web/tests/unit/foo-test.js', 'packages/legacy/tests/card-test.gts']);
    expect(nestedPlan.groups).toEqual([
      { runner: 'bun x jest {files}', cwd: 'packages/legacy', files: ['tests/unit-test.ts'] },
      { runner: 'bun x vitest run {files}', cwd: 'packages/web/vitest-child', files: ['tests/ok-test.gts'] },
    ]);

    // Root Ember package mentioning vitest only in scripts.test (without vitest dep) stays unmanaged instead of falling through to bun test.
    const hybridScript = fixture({
      pregate: null,
      baseFiles: {
        'bun.lock': '# lock\n',
        'package.json': JSON.stringify({ name: 'hybrid', devDependencies: { 'ember-cli': '^5.12.0' }, scripts: { test: 'ember test && vitest run' } }) + '\n',
        'tests/unit/a-test.js': "import { module } from 'qunit';\n",
      },
    });
    expect(detectRunner(ctxFor(hybridScript), ['tests/unit/a-test.js'])).toBeNull();

    // Positive controls: Ember + Vitest runs both .ts and .gjs/.gts via vitest; plain repo without Ember/Mocha keeps node --test; trust hash tracks Ember deps.
    const emberVitest = fixture({
      pregate: null,
      baseFiles: {
        'package.json': JSON.stringify({ name: 'vite-ember', devDependencies: { 'ember-source': '^6.0.0', 'ember-qunit': '^8.1.0', vitest: '^3.2.0' } }) + '\n',
        'tests/unit/a-test.ts': "import { test } from 'vitest';\n",
        'tests/unit/b-test.gts': "import { test } from 'vitest';\n",
      },
    });
    expect(detectRunner(ctxFor(emberVitest), [])).toBe('npx vitest run {files}');
    expect(detectRunner(ctxFor(emberVitest), ['tests/unit/a-test.ts'])).toBe('npx vitest run {files}');
    expect(detectRunner(ctxFor(emberVitest), ['tests/unit/b-test.gts'])).toBe('npx vitest run {files}');
    expect(planRuns(ctxFor(emberVitest), ['tests/unit/a-test.ts', 'tests/unit/b-test.gts']).groups).toEqual([
      { runner: 'npx vitest run {files}', cwd: '', files: ['tests/unit/a-test.ts', 'tests/unit/b-test.gts'] },
    ]);
    // A script mentioning mocha-junit-reporter is NOT a mocha test runner.
    const reporterOnly = fixture({ pregate: null, baseFiles: { 'bun.lock': '# lock\n', 'package.json': JSON.stringify({ name: 'rep', scripts: { test: 'bun test --reporter mocha-junit-reporter' } }) + '\n', 'test/a.test.ts': 'export {};\n' } });
    expect(detectRunner(ctxFor(reporterOnly), ['test/a.test.ts'])).toBe('bun test {files}');
    const plain = fixture({ pregate: null, baseFiles: { 'package.json': JSON.stringify({ name: 'plain' }) + '\n', 'test/util.test.js': 'module.exports = 1;\n' } });
    expect(detectRunner(ctxFor(plain), ['test/util.test.js'])).toBe('node --test {files}');
    const setPlain = commandSet(plain.work, [], DEFAULT_CONFIG);
    write(plain.work, 'package.json', JSON.stringify({ name: 'plain', devDependencies: { 'ember-qunit': '^8.1.0' } }) + '\n');
    const setEmber = commandSet(plain.work, [], DEFAULT_CONFIG);
    expect(setEmber).not.toBe(setPlain);
    // Changing an unmanaged dep value from truthy to "" must invalidate trust (same truthiness rule as detectRunner/isUnmanagedJsPackage).
    write(plain.work, 'package.json', JSON.stringify({ name: 'plain', devDependencies: { 'ember-qunit': '' } }) + '\n');
    expect(commandSet(plain.work, [], DEFAULT_CONFIG)).not.toBe(setEmber);
    // Padding root package.json past readRepoFile's 1 MiB cap must invalidate trust consistently with readPackageJson -> null.
    write(plain.work, 'package.json', JSON.stringify({ name: 'plain', devDependencies: { 'ember-qunit': '^8.1.0' } }) + ' '.repeat(1024 * 1024 + 32) + '\n');
    expect(commandSet(plain.work, [], DEFAULT_CONFIG)).not.toBe(setEmber);
    // Mutating scripts.test from string to array (same String() coercion) must invalidate trust consistently with isUnmanagedJsPackage.
    write(plain.work, 'package.json', JSON.stringify({ name: 'plain', scripts: { test: 'ember test' } }) + '\n');
    const setEmberScript = commandSet(plain.work, [], DEFAULT_CONFIG);
    write(plain.work, 'package.json', JSON.stringify({ name: 'plain', scripts: { test: ['ember test'] } }) + '\n');
    expect(commandSet(plain.work, [], DEFAULT_CONFIG)).not.toBe(setEmberScript);
  });

  // Value: protects=end-to-end gstack-pregate --only lanes discovers Ember *-test.* tests when app code changes, runs them under
  //   a declared runner, waives deleted .gjs tests cleanly, and returns PREGATE_INCOMPLETE (never PREGATE_LANE_FAILED) when a
  //   classic Ember or Mocha repo has no declared runner; fails_when=Ember source edits hit PREGATE_NO_LANE or crash node --test;
  //   why_new=full CLI lane proof; seam=none; no_claim=running real ember-cli binary
  test('gstack-pregate --only lanes discovers Ember tests end-to-end, waives removed .gjs tests, and fails incomplete instead of crashing on unmanaged Ember/Mocha repos', () => {
    const declared = fixture({
      pregate: {
        ...BASE_PREGATE,
        runner: 'sh -c \'echo "1..1"; echo "ok 1 - $1"\' ember-suite {files}',
        dependencies: { 'docs/**': [] },
      },
      baseFiles: {
        'app/components/foo.js': 'export default function foo() { return 1; }\n',
        'tests/integration/components/foo-test.js': "import foo from '../../../app/components/foo';\nexport { foo };\n",
        'tests/unit/old-test.gjs': "import { module, test } from 'qunit';\nmodule('old', () => { test('x', () => {}); });\n",
      },
    });
    commit(declared, { '.github/workflows/free-tests.yml': null, '.github/workflows/windows.yml': null }, 'no workflows');
    declared.git('push', '-q', 'origin', 'HEAD:main');
    declared.git('fetch', '-q', 'origin');
    commit(declared, {
      'app/components/foo.js': 'export default function foo() { return 2; }\n',
      'tests/unit/old-test.gjs': null,
    });
    const ok = pregate(declared, ['--only', 'lanes', '--explain']);
    expect(ok.status).toBe(EXIT.ok);
    expect(ok.out).not.toContain('PREGATE_NO_LANE');
    expect(ok.out).toContain('tests/integration/components/foo-test.js ← app/components/foo.js (import)');
    expect(ok.out).toContain('removed (no lane owed): tests/unit/old-test.gjs');
    expect(check(declared, 'lanes').status).toBe('pass');

    // Classic Ember without declared runner -> discovers foo-test.js, exits incomplete (PREGATE_INCOMPLETE), NOT PREGATE_LANE_FAILED.
    const classicEmber = fixture({
      pregate: { ...BASE_PREGATE, runner: null, dependencies: { 'docs/**': [] } },
      baseFiles: {
        'package.json': JSON.stringify({ name: 'classic-ember', devDependencies: { 'ember-cli': '^5.12.0', 'ember-qunit': '^8.1.0' }, scripts: { test: 'ember test' } }) + '\n',
        'app/components/foo.js': 'export default 1;\n',
        'tests/integration/components/foo-test.js': "import foo from '../../../app/components/foo';\nimport { module } from 'qunit';\nmodule(String(foo));\n",
      },
    });
    commit(classicEmber, { '.github/workflows/free-tests.yml': null, '.github/workflows/windows.yml': null }, 'no workflows');
    classicEmber.git('push', '-q', 'origin', 'HEAD:main');
    classicEmber.git('fetch', '-q', 'origin');
    commit(classicEmber, { 'app/components/foo.js': 'export default 2;\n' });
    const emberRes = pregate(classicEmber, ['--only', 'lanes', '--explain']);
    expect(emberRes.out).not.toContain('PREGATE_NO_LANE');
    expect(emberRes.out).not.toContain('PREGATE_LANE_FAILED');
    expect(emberRes.out).toContain('tests/integration/components/foo-test.js ← app/components/foo.js (import)');
    expect(check(classicEmber, 'lanes')).toMatchObject({ status: 'incomplete', code: 'PREGATE_INCOMPLETE' });

    // Non-Ember Mocha repo using test/*-test.js without declared runner -> discovers calc-test.js, exits incomplete (not node --test crash).
    const mochaRepo = fixture({
      pregate: { ...BASE_PREGATE, runner: null, dependencies: { 'docs/**': [] } },
      baseFiles: {
        'package.json': JSON.stringify({ name: 'mocha-app', devDependencies: { mocha: '^10.7.0' }, scripts: { test: 'mocha' } }) + '\n',
        'lib/calc.js': 'exports.add = (a, b) => a + b;\n',
        'test/calc-test.js': "const { add } = require('../lib/calc');\ndescribe('calc', () => { it('adds', () => add(1, 2)); });\n",
      },
    });
    commit(mochaRepo, { '.github/workflows/free-tests.yml': null, '.github/workflows/windows.yml': null }, 'no workflows');
    mochaRepo.git('push', '-q', 'origin', 'HEAD:main');
    mochaRepo.git('fetch', '-q', 'origin');
    commit(mochaRepo, { 'lib/calc.js': 'exports.add = (a, b) => b + a;\n' });
    const mochaRes = pregate(mochaRepo, ['--only', 'lanes', '--explain']);
    expect(mochaRes.out).not.toContain('PREGATE_NO_LANE');
    expect(mochaRes.out).not.toContain('PREGATE_LANE_FAILED');
    expect(mochaRes.out).toContain('test/calc-test.js ← lib/calc.js (import)');
    expect(check(mochaRepo, 'lanes')).toMatchObject({ status: 'incomplete', code: 'PREGATE_INCOMPLETE' });
  }, 60_000);
});

// Reported by @Markhenn (#5377); rebuilt from gstack#5904 by @ferqis.
describe('shell suites and dependencies entries that select nothing (#5377)', () => {
  const noWorkflows = (repo: ReturnType<typeof fixture>) => {
    commit(repo, { '.github/workflows/free-tests.yml': null, '.github/workflows/windows.yml': null }, 'no workflows');
    repo.git('push', '-q', 'origin', 'HEAD:main');
    repo.git('fetch', '-q', 'origin');
  };

  test('a *.test.sh suite runs through the declared runner when its script changes', () => {
    for (const f of ['tools/check-map.test.sh', 'a.test.sh']) expect(isTestFile(f)).toBe(true);
    for (const f of ['tools/check-map.sh', 'tools/test.sh', 'tools/check-map.test.sh.bak', 'tools/check-map.test.shx']) expect(isTestFile(f)).toBe(false);
    const repo = fixture({
      pregate: { ...BASE_PREGATE, runner: 'sh scripts/run-tests.sh {files}', dependencies: { 'tools/check-map.sh': ['tools/check-map.test.sh'] } },
      baseFiles: {
        'tools/check-map.sh': '#!/bin/sh\necho v1\n',
        'tools/check-map.test.sh': '#!/bin/sh\n[ "$(sh tools/check-map.sh)" = v1 ]\n',
        'scripts/run-tests.sh': '#!/bin/sh\nfor f in "$@"; do sh "$f" || { echo "failed $f"; exit 1; }; done\necho "ran $*"\n',
      },
    });
    noWorkflows(repo);
    commit(repo, { 'tools/check-map.sh': '#!/bin/sh\necho v1 # same answer\n' });
    const ok = pregate(repo, ['--only', 'lanes', '--explain']);
    expect(ok.status, ok.out).toBe(EXIT.ok);
    expect(ok.out).toContain('ran tools/check-map.test.sh');
    commit(repo, { 'tools/check-map.sh': '#!/bin/sh\necho v2\n' });
    const broken = pregate(repo, ['--only', 'lanes']);
    expect(broken.status, broken.out).not.toBe(EXIT.ok);
    expect(broken.out).toContain('PREGATE_LANE_FAILED');
  }, 60_000);

  test('validate and lanes name an entry that selects nothing, and stay quiet about a helper that tests use', () => {
    const repo = fixture({
      pregate: { ...BASE_PREGATE, dependencies: { 'lib/a.js': ['tests/lonely.js'], 'lib/b.js': ['tests/gone.test.ts'], 'lib/c.js': ['tests/helper.ts'], 'lib/d.js': ['tests/d.test.ts'], 'docs/**': [] } },
      baseFiles: {
        'lib/a.js': 'module.exports = 1;\n', 'lib/b.js': 'module.exports = 1;\n', 'lib/c.js': 'module.exports = 1;\n', 'lib/d.js': 'module.exports = 1;\n',
        'tests/lonely.js': 'module.exports = 1;\n', 'tests/helper.ts': 'export const h = 1;\n',
        'tests/d.test.ts': "import { h } from './helper';\nimport { expect, test } from 'bun:test';\ntest('h', () => expect(h).toBe(1));\n",
      },
    });
    const lonely = 'dependencies["lib/a.js"] names tests/lonely.js, which selects no test: it is not a test file by its name, and no test depends on it';
    const v = runBin(repo, 'gstack-pregate', ['validate']);
    expect([v.status, v.out]).toEqual([EXIT.ok, expect.stringContaining('PREGATE_CONFIG_VALID')]);
    expect(v.err.split('\n').filter(l => l.startsWith('PREGATE_DEPENDENCY_WARN: '))).toEqual([
      `PREGATE_DEPENDENCY_WARN: ${lonely} (a warning, not a failure)`,
      'PREGATE_DEPENDENCY_WARN: dependencies["lib/b.js"] names tests/gone.test.ts, which selects no test: no such file (a warning, not a failure)',
    ]);
    noWorkflows(repo);
    commit(repo, { 'lib/a.js': 'module.exports = 2;\n' });
    const lanes = pregate(repo, ['--only', 'lanes', '--explain']);
    expect(lanes.out).toContain(lonely);
    expect(lanes.out).not.toContain('tests/gone.test.ts');
  }, 60_000);
});
