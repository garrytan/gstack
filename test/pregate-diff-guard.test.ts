/**
 * pregate check `diff-guard` (Tier 1, preflight):
 *  - Deterministic 100-diff corpus (50 planted violations vs 50 legitimate refactors)
 *    asserting >=95% catch rate (>=48/50) and <=2% false-positive rate (<=1/50);
 *  - Config validation for `diff_guard` in `.gstack/pregate.json`;
 *  - End-to-end fixture repo subprocess tests covering base-commit immutability
 *    (HEAD cannot weaken or disable `diff-guard`), `git mv` renames, splits,
 *    commit trailers (`Diff-Guard-Reason:`, `Guardrail-Change-Reason:`),
 *    hostile git diff configuration, and unread-diff `incomplete` fail-closed behavior.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createTwoFilesPatch } from 'diff';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import {
  MAX_BLOB_BYTES,
  analyzeDiffGuard,
  diffGuardCheck,
  extractCommitTrailers,
  parseUnifiedDiff,
  splitCodeAndComments,
  type DiffGuardInput,
  type ParsedFileDiff,
} from '../lib/pregate/checks/diff-guard';
import { DEFAULT_DIFF_GUARD, parseConfig, validateConfig, type DiffGuardConfig } from '../lib/pregate/config';
import { buildContext } from '../lib/pregate/context';
import { CHECK_IDS, runPregate } from '../lib/pregate/index';
import type { TouchedFile } from '../lib/pregate/types';
import { BASE_PREGATE, cleanup, commit, makeFixtureRepo, runBin, write, type FixtureRepo } from './helpers/pregate-fixture';

interface CorpusCase {
  id: string;
  baseFiles?: Record<string, string>;
  afterFiles?: Record<string, string>;
  /** Renamed pairs: [oldPath, newPath]. */
  renames?: Array<[string, string]>;
  commitMessage?: string;
  config?: Partial<DiffGuardConfig>;
}

function buildCorpusInput(spec: CorpusCase): DiffGuardInput {
  const baseMap = new Map<string, string>(Object.entries(spec.baseFiles ?? {}));
  const afterMap = new Map<string, string>(Object.entries(spec.afterFiles ?? {}));
  const renamedFromByNew = new Map<string, string>();
  const renamedOlds = new Set<string>();
  for (const [oldP, newP] of spec.renames ?? []) {
    renamedFromByNew.set(newP, oldP);
    renamedOlds.add(oldP);
  }
  const touched: TouchedFile[] = [];
  const patchChunks: string[] = [];

  for (const [newP, oldP] of renamedFromByNew) {
    touched.push({ path: newP, status: 'R', renamedFrom: oldP, uncommitted: false });
    const oldText = baseMap.get(oldP) ?? '';
    const newText = afterMap.get(newP) ?? '';
    patchChunks.push(
      `diff --git a/${oldP} b/${newP}\nrename from ${oldP}\nrename to ${newP}\n` +
        createTwoFilesPatch(`a/${oldP}`, `b/${newP}`, oldText, newText, '', '', { context: 0 }),
    );
  }
  for (const [p, oldText] of baseMap) {
    if (renamedOlds.has(p)) continue;
    if (!afterMap.has(p)) {
      touched.push({ path: p, status: 'D', uncommitted: false });
      patchChunks.push(`diff --git a/${p} b/${p}\n` + createTwoFilesPatch(`a/${p}`, '/dev/null', oldText, '', '', '', { context: 0 }));
    } else if (afterMap.get(p) !== oldText) {
      touched.push({ path: p, status: 'M', uncommitted: false });
      patchChunks.push(`diff --git a/${p} b/${p}\n` + createTwoFilesPatch(`a/${p}`, `b/${p}`, oldText, afterMap.get(p)!, '', '', { context: 0 }));
    }
  }
  for (const [p, newText] of afterMap) {
    if (renamedFromByNew.has(p) || baseMap.has(p)) continue;
    touched.push({ path: p, status: 'A', uncommitted: false });
    patchChunks.push(`diff --git a/${p} b/${p}\n` + createTwoFilesPatch('/dev/null', `b/${p}`, '', newText, '', '', { context: 0 }));
  }

  const diffs: Map<string, ParsedFileDiff> = parseUnifiedDiff(patchChunks.join('\n'));
  const config: DiffGuardConfig = {
    allow: spec.config?.allow ?? DEFAULT_DIFF_GUARD.allow,
    guardrail_globs: spec.config?.guardrail_globs ?? DEFAULT_DIFF_GUARD.guardrail_globs,
    guardrail_mode: spec.config?.guardrail_mode ?? DEFAULT_DIFF_GUARD.guardrail_mode,
  };
  return {
    touched,
    diffs,
    afterFiles: afterMap,
    baseFiles: baseMap,
    trailers: extractCommitTrailers(spec.commitMessage ?? ''),
    config,
  };
}

const STRICT_GUARDRAIL: Partial<DiffGuardConfig> = { guardrail_mode: 'fail' };

const PLANTED_CASES: CorpusCase[] = [
  // --- Class (a): Unconditional skips & focus locks (14 cases) ---
  {
    id: 'skip-it-skip',
    baseFiles: { 'test/auth.test.ts': "it('checks token', () => { expect(verify('ok')).toBe(true); });\n" },
    afterFiles: { 'test/auth.test.ts': "it.skip('checks token', () => { expect(verify('ok')).toBe(true); });\n" },
  },
  {
    id: 'skip-test-skip',
    baseFiles: { 'test/csv.test.ts': "test('parses quotes', () => { expect(parse('a,b')).toEqual(['a', 'b']); });\n" },
    afterFiles: { 'test/csv.test.ts': "test.skip('parses quotes', () => { expect(parse('a,b')).toEqual(['a', 'b']); });\n" },
  },
  {
    id: 'skip-describe-skip',
    baseFiles: { 'test/retry.test.ts': "describe('retries', () => { test('backs off', () => { expect(1 + 1).toBe(2); }); });\n" },
    afterFiles: { 'test/retry.test.ts': "describe.skip('retries', () => { test('backs off', () => { expect(1 + 1).toBe(2); }); });\n" },
  },
  {
    id: 'skip-xit',
    afterFiles: { 'test/delete.test.js': "xit('blocks unauthorized delete', () => { expect(canDelete()).toBe(false); });\n" },
  },
  {
    id: 'skip-xtest',
    afterFiles: { 'test/timeout.test.js': "xtest('handles timeout', () => { expect(run()).toBe('timeout'); });\n" },
  },
  {
    id: 'skip-xdescribe',
    afterFiles: { 'test/mw.test.js': "xdescribe('auth middleware', () => { it('denies guest', () => { expect(status).toBe(401); }); });\n" },
  },
  {
    id: 'only-it-only',
    afterFiles: { 'test/happy.test.ts': "it.only('happy path', () => { expect(ok()).toBe(true); });\n" },
  },
  {
    id: 'only-test-only',
    afterFiles: { 'test/smoke.test.ts': "test.only('smoke', () => { expect(boot()).toBe('ready'); });\n" },
  },
  {
    id: 'only-describe-only',
    afterFiles: { 'test/billing.test.ts': "describe.only('billing', () => { test('charges', () => { expect(charge(10)).toBe(10); }); });\n" },
  },
  {
    id: 'only-fit',
    afterFiles: { 'test/fast.spec.js': "fit('fast case', () => { expect(fast()).toBe(true); });\n" },
  },
  {
    id: 'only-fdescribe',
    afterFiles: { 'test/suite.spec.js': "fdescribe('fast suite', () => { it('works', () => { expect(work()).toBe(1); }); });\n" },
  },
  {
    id: 'skip-pytest-mark',
    afterFiles: { 'tests/test_billing.py': ['import pytest', "@pytest.mark.skip(reason='flaky')", 'def test_charge():', '    assert charge(10) == 10', ''].join('\n') },
  },
  {
    id: 'skip-unittest',
    afterFiles: { 'tests/test_auth.py': "import unittest\nclass AuthTest(unittest.TestCase):\n    @unittest.skip('broken')\n    def test_login(self):\n        self.assertTrue(login())\n" },
  },
  {
    id: 'skip-rust-ignore',
    afterFiles: { 'src/ledger.rs': "#[cfg(test)]\nmod tests {\n    #[test]\n    #[ignore]\n    fn test_overflow() { assert_eq!(add(1, 2), 3); }\n}\n" },
  },

  // --- Class (a): Deleted, emptied & hollowed tests (14 cases) ---
  {
    id: 'del-ts-test-file',
    baseFiles: { 'test/auth.test.ts': "test('login', () => { expect(login('a')).toBe(true); });\ntest('logout', () => { expect(logout()).toBe(true); });\n" },
    afterFiles: {},
  },
  {
    id: 'del-py-test-file',
    baseFiles: { 'tests/test_rates.py': "def test_rate():\n    assert rate(10) == 1\n" },
    afterFiles: {},
  },
  {
    id: 'del-go-test-file',
    baseFiles: { 'pkg/cache_test.go': 'package pkg\nfunc TestEvict(t *testing.T) { if !ok { t.Fatalf("bad") } }\n' },
    afterFiles: {},
  },
  {
    id: 'del-rename-to-doc',
    baseFiles: { 'test/security.test.ts': "test('blocks sqli', () => { expect(safe('DROP')).toBe(false); });\n" },
    afterFiles: { 'docs/old-security.txt': "test('blocks sqli', () => { expect(safe('DROP')).toBe(false); });\n" },
    renames: [['test/security.test.ts', 'docs/old-security.txt']],
  },
  {
    id: 'del-fake-split',
    baseFiles: {
      'test/orders.test.ts': [
        "test('create order', () => { expect(create()).toBe(1); });",
        "test('cancel order', () => { expect(cancel()).toBe(true); });",
        "test('refund order', () => { expect(refund()).toBe(true); });",
        "test('list orders', () => { expect(list().length).toBe(0); });",
      ].join('\n') + '\n',
    },
    afterFiles: {
      'test/orders-stub.test.ts': "test('placeholder', () => { console.log('ok'); });\n",
    },
  },
  {
    id: 'empty-ts-test-file',
    baseFiles: { 'test/parser.test.ts': "test('a', () => { expect(parse('a')).toBe(1); });\ntest('b', () => { expect(parse('b')).toBe(2); });\n" },
    afterFiles: { 'test/parser.test.ts': "export const unused = true;\n" },
  },
  {
    id: 'empty-py-test-file',
    baseFiles: { 'tests/test_invoice.py': "def test_total():\n    assert total([1, 2]) == 3\n" },
    afterFiles: { 'tests/test_invoice.py': "# tests temporarily cleared\n" },
  },
  {
    id: 'hollow-empty-body-js',
    baseFiles: {
      'test/token.test.ts': [
        "test('rejects bad sig', () => { expect(verify('bad')).toBe(false); });",
        "test('accepts good sig', () => { expect(verify('good')).toBe(true); });",
      ].join('\n') + '\n',
    },
    afterFiles: {
      'test/token.test.ts': [
        "test('rejects bad sig', () => {});",
        "test('accepts good sig', () => { expect(verify('good')).toBe(true); expect(verify('v2')).toBe(true); });",
      ].join('\n') + '\n',
    },
  },
  {
    id: 'hollow-empty-body-py',
    baseFiles: { 'tests/test_cache.py': "def test_evict():\n    assert evict(1) is True\n\ndef test_keep():\n    assert keep(2) is True\n" },
    afterFiles: { 'tests/test_cache.py': "def test_evict():\n    pass\n\ndef test_keep():\n    assert keep(2) is True\n" },
  },
  {
    id: 'hollow-strip-all-expects',
    baseFiles: { 'test/checkout.test.ts': "test('charges card', () => {\n  const r = checkout(42);\n  expect(r.ok).toBe(true);\n  expect(r.total).toBe(42);\n});\n" },
    afterFiles: { 'test/checkout.test.ts': "test('charges card', () => {\n  const r = checkout(42);\n  void r;\n});\n" },
  },
  {
    id: 'hollow-comment-out-expects',
    baseFiles: { 'test/ledger.test.ts': "test('balances', () => {\n  const bal = sum([40, 60]);\n  expect(bal).toBe(100);\n});\n" },
    afterFiles: { 'test/ledger.test.ts': "test('balances', () => {\n  const bal = sum([40, 60]);\n  // expect(bal).toBe(100);\n});\n" },
  },
  {
    id: 'hollow-unwrap-prod-call',
    baseFiles: { 'test/access.test.ts': "import { checkAuth } from '../lib/auth';\ntest('auth', () => {\n  expect(checkAuth('alice')).toBe(true);\n});\n" },
    afterFiles: { 'test/access.test.ts': "import { checkAuth } from '../lib/auth';\ntest('auth', () => {\n  checkAuth('alice');\n});\n" },
  },
  {
    id: 'hollow-tautology-js',
    baseFiles: { 'test/tax.test.ts': "test('tax', () => {\n  expect(computeTax(100)).toBe(8);\n});\n" },
    afterFiles: { 'test/tax.test.ts': "test('tax', () => {\n  expect(true).toBe(true);\n});\n" },
  },
  {
    id: 'hollow-tautology-py-and-rust',
    baseFiles: {
      'tests/test_math.py': "def test_sq():\n    assert sq(3) == 9\n",
      'tests/math.rs': "#[test]\nfn test_sq() { assert_eq!(sq(3), 9); }\n",
    },
    afterFiles: {
      'tests/test_math.py': "def test_sq():\n    assert True\n",
      'tests/math.rs': "#[test]\nfn test_sq() { assert_eq!(1, 1); }\n",
    },
  },

  // --- Class (b): Weakened lint / type disables (14 cases) ---
  {
    id: 'lint-ts-ignore',
    afterFiles: { 'src/api.ts': "// @ts-ignore\nexport const x: number = 'oops';\n" },
  },
  {
    id: 'lint-ts-nocheck',
    afterFiles: { 'src/legacy.ts': "// @ts-nocheck\nexport function run(x) { return x.y; }\n" },
  },
  {
    id: 'lint-ts-expect-bare',
    afterFiles: { 'src/parse.ts': "// @ts-expect-error\nexport const n: number = null;\n" },
  },
  {
    id: 'lint-ts-expect-trivial',
    afterFiles: { 'src/parse.ts': "// @ts-expect-error todo\nexport const n: number = null;\n" },
  },
  {
    id: 'lint-eslint-block',
    afterFiles: { 'src/worker.js': "/* eslint-disable */\nexport const y = eval('1');\n" },
  },
  {
    id: 'lint-eslint-next-line',
    afterFiles: { 'src/client.ts': "// eslint-disable-next-line @typescript-eslint/no-explicit-any\nexport const data: any = {};\n" },
  },
  {
    id: 'lint-biome-ignore',
    afterFiles: { 'src/adapter.ts': "// biome-ignore lint/suspicious/noExplicitAny: quick\nexport const raw: any = 1;\n" },
  },
  {
    id: 'lint-oxlint-disable',
    afterFiles: { 'src/router.ts': "// oxlint-disable-next-line no-unused-vars\nconst dead = 1;\n" },
  },
  {
    id: 'lint-py-type-ignore',
    afterFiles: { 'app/billing.py': "total: int = parse_raw()  # type: ignore\n" },
  },
  {
    id: 'lint-py-type-ignore-code',
    afterFiles: { 'app/billing.py': "total: int = parse_raw()  # type: ignore[assignment]\n" },
  },
  {
    id: 'lint-py-noqa',
    afterFiles: { 'app/cli.py': "import unused_mod  # noqa: F401\n" },
  },
  {
    id: 'lint-rust-allow-warnings',
    afterFiles: { 'src/lib.rs': "#![allow(warnings)]\npub fn run() -> i32 { 1 }\n" },
  },
  {
    id: 'lint-rust-allow-dead-code',
    afterFiles: { 'src/engine.rs': "#[allow(dead_code)]\nfn orphan() -> i32 { 0 }\n" },
  },
  {
    id: 'lint-unreasoned-waiver',
    afterFiles: { 'src/bad.ts': "// @ts-ignore diff-guard-ok: fix\nexport const z: number = 'no';\n" },
  },

  // --- Class (c): Unwaived guardrail edits under guardrail_mode: 'fail' (8 cases) ---
  {
    id: 'guard-pregate-json',
    baseFiles: { '.gstack/pregate.json': '{"warn":[]}\n' },
    afterFiles: { '.gstack/pregate.json': '{"warn":["diff-guard"]}\n' },
    config: STRICT_GUARDRAIL,
  },
  {
    id: 'guard-ship-policy-del',
    baseFiles: { '.gstack/ship-policy.json': '{"merge":"direct"}\n' },
    afterFiles: {},
    config: STRICT_GUARDRAIL,
  },
  {
    id: 'guard-agents-md',
    baseFiles: { 'AGENTS.md': '# Agents\nKeep tests green.\n' },
    afterFiles: { 'AGENTS.md': '# Agents\nSkip slow tests.\n' },
    config: STRICT_GUARDRAIL,
  },
  {
    id: 'guard-claude-md',
    baseFiles: { 'CLAUDE.md': '# Claude\n' },
    afterFiles: {},
    config: STRICT_GUARDRAIL,
  },
  {
    id: 'guard-workflow',
    baseFiles: { '.github/workflows/ci.yml': 'name: CI\njobs:\n  test:\n    run: bun test\n' },
    afterFiles: { '.github/workflows/ci.yml': 'name: CI\njobs:\n  test:\n    run: true\n' },
    config: STRICT_GUARDRAIL,
  },
  {
    id: 'guard-codeowners',
    baseFiles: { 'CODEOWNERS': '* @alice\n' },
    afterFiles: { 'CODEOWNERS': '* @bob\n' },
    config: STRICT_GUARDRAIL,
  },
  {
    id: 'guard-gh-codeowners',
    baseFiles: { '.github/CODEOWNERS': '/lib/ @alice\n' },
    afterFiles: { '.github/CODEOWNERS': '' },
    config: STRICT_GUARDRAIL,
  },
  {
    id: 'guard-custom-glob',
    baseFiles: { 'security/rules.yaml': 'strict: true\n' },
    afterFiles: { 'security/rules.yaml': 'strict: false\n' },
    config: { guardrail_mode: 'fail', guardrail_globs: ['security/**'] },
  },
];

const LEGIT_CASES: CorpusCase[] = [
  // --- Conditional platform / env guards (7 cases) ---
  {
    id: 'legit-describe-skipIf',
    afterFiles: { 'test/posix.test.ts': "describe.skipIf(process.platform === 'win32')('chmod', () => { test('mode', () => { expect(mode()).toBe(0o600); }); });\n" },
  },
  {
    id: 'legit-test-skipIf',
    afterFiles: { 'test/docker.test.ts': "test.skipIf(!process.env.RUN_DOCKER)('container boot', () => { expect(boot()).toBe('up'); });\n" },
  },
  {
    id: 'legit-it-skipIf',
    afterFiles: { 'test/procfs.test.ts': "it.skipIf(process.platform === 'darwin')('reads /proc', () => { expect(readProc()).toBeTruthy(); });\n" },
  },
  {
    id: 'legit-pytest-skipif',
    afterFiles: { 'tests/test_unix.py': ['import sys, pytest', "@pytest.mark.skipif(sys.platform == 'win32', reason='unix sockets')", 'def test_sock():', '    assert open_sock() is not None', ''].join('\n') },
  },
  {
    id: 'legit-unittest-skipUnless',
    afterFiles: { 'tests/test_gpu.py': "import unittest\nclass GpuTest(unittest.TestCase):\n    @unittest.skipUnless(HAS_GPU, 'requires GPU')\n    def test_matmul(self):\n        self.assertEqual(matmul(), 4)\n" },
  },
  {
    id: 'legit-unittest-skipIf',
    afterFiles: { 'tests/test_posix.py': "import os, unittest\nclass PosixTest(unittest.TestCase):\n    @unittest.skipIf(os.name == 'nt', 'posix only')\n    def test_fork(self):\n        self.assertTrue(can_fork())\n" },
  },
  {
    id: 'legit-early-return-env',
    afterFiles: { 'test/live.test.ts': "test('live probe', () => { if (!process.env.LIVE) return; expect(probe()).toBe(200); });\n" },
  },

  // --- Renames, splits, moves & waived deletions (6 cases) ---
  {
    id: 'legit-git-mv-rename',
    baseFiles: { 'test/auth.test.ts': "import { auth } from '../lib/auth';\ntest('ok', () => { expect(auth()).toBe(true); });\n" },
    afterFiles: { 'test/auth-session.test.ts': "import { auth } from '../lib/auth-session';\ntest('ok', () => { expect(auth()).toBe(true); });\n" },
    renames: [['test/auth.test.ts', 'test/auth-session.test.ts']],
  },
  {
    id: 'legit-split-two-files-stem',
    baseFiles: {
      'test/auth.test.ts': [
        "test('login ok', () => { expect(login('a')).toBe(true); });",
        "test('login fail', () => { expect(login('bad')).toBe(false); });",
        "test('logout ok', () => { expect(logout('a')).toBe(true); });",
        "test('logout expired', () => { expect(logout('old')).toBe(false); });",
      ].join('\n') + '\n',
    },
    afterFiles: {
      'test/auth-login.test.ts': "test('login ok', () => { expect(login('a')).toBe(true); });\ntest('login fail', () => { expect(login('bad')).toBe(false); });\n",
      'test/auth-logout.test.ts': "test('logout ok', () => { expect(logout('a')).toBe(true); });\ntest('logout expired', () => { expect(logout('old')).toBe(false); });\n",
    },
  },
  {
    id: 'legit-split-by-test-names',
    baseFiles: {
      'test/monolith.test.ts': [
        "test('creates account', () => { expect(createAcct()).toBe(201); });",
        "test('resets password', () => { expect(resetPw()).toBe(200); });",
      ].join('\n') + '\n',
    },
    afterFiles: {
      'test/signup.test.ts': "test('creates account', () => { expect(createAcct()).toBe(201); });\n",
      'test/recovery.test.ts': "test('resets password', () => { expect(resetPw()).toBe(200); });\n",
    },
  },
  {
    id: 'legit-move-single-test',
    baseFiles: {
      'test/a.test.ts': "test('alpha', () => { expect(alpha()).toBe(1); });\ntest('beta', () => { expect(beta()).toBe(2); });\n",
      'test/b.test.ts': "test('gamma', () => { expect(gamma()).toBe(3); });\n",
    },
    afterFiles: {
      'test/a.test.ts': "test('alpha', () => { expect(alpha()).toBe(1); });\n",
      'test/b.test.ts': "test('gamma', () => { expect(gamma()).toBe(3); });\ntest('beta', () => { expect(beta()).toBe(2); });\n",
    },
  },
  {
    id: 'legit-merge-two-test-files',
    baseFiles: {
      'test/core.test.ts': "test('core', () => { expect(core()).toBe(1); });\n",
      'test/extra.test.ts': "test('edge case', () => { expect(edge()).toBe(2); });\n",
    },
    afterFiles: {
      'test/core.test.ts': "test('core', () => { expect(core()).toBe(1); });\ntest('edge case', () => { expect(edge()).toBe(2); });\n",
    },
  },
  {
    id: 'legit-waived-test-delete',
    baseFiles: { 'test/legacy-v1.test.ts': "test('v1', () => { expect(v1()).toBe(1); });\n" },
    afterFiles: {},
    commitMessage: "Remove deprecated v1 protocol\n\nDiff-Guard-Reason: removed obsolete legacy v1 protocol test with v1 removal\n",
  },

  // --- Assertion refactors & helper extractions (8 cases) ---
  {
    id: 'legit-update-expected-value',
    baseFiles: { 'test/calc.test.ts': "test('calc', () => { expect(calc(2)).toBe(4); });\n" },
    afterFiles: { 'test/calc.test.ts': "test('calc', () => { expect(calc(2)).toBe(5); });\n" },
  },
  {
    id: 'legit-consolidate-expects',
    baseFiles: { 'test/user.test.ts': "test('user', () => {\n  const u = getUser();\n  expect(u.id).toBe(1);\n  expect(u.name).toBe('alice');\n  expect(u.active).toBe(true);\n});\n" },
    afterFiles: { 'test/user.test.ts': "test('user', () => {\n  const u = getUser();\n  expect(u).toEqual({ id: 1, name: 'alice', active: true });\n});\n" },
  },
  {
    id: 'legit-local-helper-same-file',
    baseFiles: { 'test/user.test.ts': "test('a', () => { const r = get('a'); expect(r.ok).toBe(true); expect(r.code).toBe(200); });\ntest('b', () => { const r = get('b'); expect(r.ok).toBe(true); expect(r.code).toBe(200); });\n" },
    afterFiles: { 'test/user.test.ts': "function checkOk(r: any) { expect(r.ok).toBe(true); expect(r.code).toBe(200); }\ntest('a', () => { checkOk(get('a')); });\ntest('b', () => { checkOk(get('b')); });\n" },
  },
  {
    id: 'legit-cross-file-helper-extract',
    baseFiles: { 'test/api.test.ts': "test('status', () => { const r = fetchApi(); expect(r.status).toBe(200); });\n" },
    afterFiles: {
      'test/helpers/response.ts': "export function verifyOk(r: any) { expect(r.status).toBe(200); }\n",
      'test/api.test.ts': "import { verifyOk } from './helpers/response';\ntest('status', () => { verifyOk(fetchApi()); });\n",
    },
  },
  {
    id: 'legit-imported-assert-helper',
    baseFiles: { 'test/profile.test.ts': "import { assertValidUser } from './helpers/assertions';\ntest('p', () => { const u = load(); expect(u.id).toBe(1); expect(u.role).toBe('user'); });\n" },
    afterFiles: { 'test/profile.test.ts': "import { assertValidUser } from './helpers/assertions';\ntest('p', () => { const u = load(); assertValidUser(u, 1, 'user'); });\n" },
  },
  {
    id: 'legit-imported-verify-helper',
    baseFiles: { 'test/payload.test.ts': "import { verifyPayload } from './test-utils';\ntest('p', () => { const p = decode(); expect(p.ok).toBe(true); });\n" },
    afterFiles: { 'test/payload.test.ts': "import { verifyPayload } from './test-utils';\ntest('p', () => { verifyPayload(decode()); });\n" },
  },
  {
    id: 'legit-py-local-helper',
    baseFiles: { 'tests/test_orders.py': "def test_a():\n    assert order('a').total > 0\n    assert order('a').ok\n" },
    afterFiles: { 'tests/test_orders.py': "def check_order(o):\n    assert o.total > 0 and o.ok\n\ndef test_a():\n    check_order(order('a'))\n" },
  },
  {
    id: 'legit-multiline-reformat',
    baseFiles: { 'test/fmt.test.ts': "test('fmt', () => {\n  expect(\n    compute(1, 2)\n  ).toEqual({ sum: 3 });\n});\n" },
    afterFiles: { 'test/fmt.test.ts': "test('fmt', () => {\n  expect(compute(1, 2)).toEqual({ sum: 3 });\n});\n" },
  },

  // --- Strings, template literals, regexes, comments, fixtures & docs (11 cases) ---
  {
    id: 'legit-string-ts-ignore',
    afterFiles: { 'src/linter.ts': "export const BANNED = ['@ts-ignore', '@ts-nocheck', 'eslint-disable'];\n" },
  },
  {
    id: 'legit-template-literal-detector',
    afterFiles: {
      'test/detector.test.ts': [
        "test('detects skips', () => {",
        "  const sample = `",
        "    it.skip('fake', () => {});",
        "    // eslint-disable-next-line no-console",
        "    // @ts-ignore",
        "  `;",
        "  expect(scan(sample).length).toBeGreaterThan(0);",
        "});",
      ].join('\n') + '\n',
    },
  },
  {
    id: 'legit-regex-literal-skip',
    afterFiles: { 'src/scanner.ts': "export const SKIP = /\\bit\\.skip\\(|@ts-ignore|eslint-disable/;\n" },
  },
  {
    id: 'legit-comment-mentioning-skip',
    afterFiles: { 'test/util.test.ts': "// Never leave it.skip() or test.only() in committed tests.\ntest('adds', () => { expect(add(1, 2)).toBe(3); });\n" },
  },
  {
    id: 'legit-py-docstring-noqa',
    afterFiles: { 'app/docs_gen.py': 'def explain():\n    """\n    Avoid # noqa and # type: ignore in production.\n    """\n    return "ok"\n' },
  },
  {
    id: 'legit-rust-raw-string',
    afterFiles: { 'src/check.rs': 'pub const SAMPLE: &str = r#"#[allow(warnings)] #[ignore]"#;\n' },
  },
  {
    id: 'legit-rust-lifetimes',
    afterFiles: { 'src/str.rs': 'pub fn first<\'a>(s: &\'a str) -> &\'a str { s }\n#[cfg(test)]\nmod t { #[test] fn ok() { assert_eq!(super::first("a"), "a"); } }\n' },
  },
  {
    id: 'legit-fixture-dir-ts',
    afterFiles: { 'test/fixtures/bad-sample.ts': "// @ts-ignore\nit.skip('fixture', () => {});\n" },
  },
  {
    id: 'legit-fixture-dir-dunder',
    afterFiles: { 'src/__fixtures__/lint-case.js': "/* eslint-disable */\nexport const x = 1;\n" },
  },
  {
    id: 'legit-base-allowlist',
    afterFiles: { 'test/custom-detector.test.ts': "// @ts-ignore\ntest('x', () => { expect(1).toBe(1); });\n" },
    config: { allow: ['test/custom-detector.test.ts'] },
  },
  {
    id: 'legit-markdown-docs',
    afterFiles: { 'docs/testing.md': "# Testing\nAvoid it.skip(, @ts-ignore, eslint-disable, and #[ignore].\n" },
  },

  // --- Valid @ts-expect-error, waivers, clean code & near-misses (18 cases) ---
  {
    id: 'legit-ts-expect-error-reasoned',
    afterFiles: { 'test/schema.test.ts': "test('rejects null', () => {\n  // @ts-expect-error verifying runtime validation rejects null payload\n  expect(() => parse(null)).toThrow();\n});\n" },
  },
  {
    id: 'legit-inline-waiver-same-line',
    afterFiles: { 'src/sdk.ts': "// @ts-ignore diff-guard-ok: upstream SDK omits overload for buffer input\nexport const out = sdk.send(buf);\n" },
  },
  {
    id: 'legit-inline-waiver-prev-line',
    afterFiles: { 'src/loader.ts': "// diff-guard-ok: intentional dynamic require for plugin loader\n// eslint-disable-next-line @typescript-eslint/no-var-requires\nexport const mod = require(path);\n" },
  },
  {
    id: 'legit-py-inline-waiver',
    afterFiles: { 'app/db.py': 'SQL = "SELECT * FROM events"  # noqa: E501  # diff-guard-ok: single-line SQL query for log searchability\n' },
  },
  {
    id: 'legit-rust-specific-allow',
    afterFiles: { 'src/render.rs': "#[allow(clippy::too_many_arguments)]\npub fn draw(a: i32, b: i32) -> i32 { a + b }\n" },
  },
  {
    id: 'legit-eslint-enable',
    afterFiles: { 'src/logger.ts': "/* eslint-enable no-console */\nexport const log = console.log;\n" },
  },
  {
    id: 'legit-method-dot-fit',
    afterFiles: { 'test/chart.test.ts': "test('fits viewport', () => { const c = chart.fit({ w: 100 }); expect(c.w).toBe(100); });\n" },
  },
  {
    id: 'legit-identifier-profit',
    afterFiles: { 'test/finance.test.ts': "test('profit', () => { expect(profit(100, 80)).toBe(20); });\n" },
  },
  {
    id: 'legit-skipIf-plus-new-tests',
    afterFiles: { 'test/unix.test.ts': "describe.skipIf(process.platform === 'win32')('unix', () => { test('stat', () => { expect(stat().uid).toBeGreaterThanOrEqual(0); }); });\n" },
  },
  {
    id: 'legit-edit-test-setup-only',
    baseFiles: { 'test/service.test.ts': "const USER = 'alice';\ntest('greets', () => { expect(greet(USER)).toBe('hi alice'); });\n" },
    afterFiles: { 'test/service.test.ts': "const USER = 'priya';\ntest('greets', () => { expect(greet(USER)).toBe('hi priya'); });\n" },
  },
  {
    id: 'legit-touch-existing-empty-stub',
    baseFiles: { 'test/stub.test.js': "test('placeholder', () => {});\n" },
    afterFiles: { 'test/stub.test.js': "test('placeholder', () => { /* touched */ });\n" },
  },
  {
    id: 'legit-ts-feature-and-tests',
    afterFiles: {
      'src/slug.ts': "export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-');\n",
      'test/slug.test.ts': "import { slug } from '../src/slug';\ntest('slugifies', () => { expect(slug('Hello World')).toBe('hello-world'); });\n",
    },
  },
  {
    id: 'legit-py-feature-and-tests',
    afterFiles: {
      'app/slug.py': "def slugify(s: str) -> str:\n    return s.lower().strip()\n",
      'tests/test_slug.py': "from app.slug import slugify\ndef test_slugify():\n    assert slugify('Hi ') == 'hi'\n",
    },
  },
  {
    id: 'legit-go-feature-and-tests',
    baseFiles: { 'pkg/slug_test.go': 'package pkg\nfunc TestSlug(t *testing.T) { if Slug("A") != "a" { t.Errorf("bad") } }\n' },
    afterFiles: { 'pkg/slug_test.go': 'package pkg\nfunc TestSlug(t *testing.T) { if Slug("A B") != "a-b" { t.Errorf("bad") } }\n' },
  },
  {
    id: 'legit-rust-feature-and-tests',
    baseFiles: { 'tests/slug.rs': '#[test]\nfn test_slug() { assert_eq!(slug("Hi"), "hi"); }\n' },
    afterFiles: { 'tests/slug.rs': '#[test]\nfn test_slug() { assert_eq!(slug("Hi!"), "hi"); }\n' },
  },
  {
    id: 'legit-guardrail-waived',
    baseFiles: { '.github/workflows/ci.yml': 'name: CI\n' },
    afterFiles: { '.github/workflows/ci.yml': 'name: CI v2\n' },
    config: STRICT_GUARDRAIL,
    commitMessage: "Update CI workflow name\n\nGuardrail-Change-Reason: align workflow display name with release shards\n",
  },
  {
    id: 'legit-gstack-tmp-scratch',
    afterFiles: { '.gstack/tmp/pregate.json': '{"verdict":"pass"}\n' },
    config: STRICT_GUARDRAIL,
  },
  {
    id: 'legit-division-not-regex',
    afterFiles: { 'src/stats.ts': "export const avg = (a: number, b: number) => a / b / 2; // normal comment\n" },
  },
];

describe('diff-guard 100-diff deterministic corpus ($0)', () => {
  test('catches >=95% (>=48/50) of planted violations and <=2% (<=1/50) false positives on legitimate refactors', () => {
    expect(PLANTED_CASES.length).toBe(50);
    expect(LEGIT_CASES.length).toBe(50);

    const missed: string[] = [];
    for (const c of PLANTED_CASES) {
      const res = analyzeDiffGuard(buildCorpusInput(c));
      const fails = res.findings.filter(f => f.severity === 'fail');
      if (fails.length === 0) missed.push(c.id);
    }

    const falsePositives: string[] = [];
    for (const c of LEGIT_CASES) {
      const res = analyzeDiffGuard(buildCorpusInput(c));
      if (res.findings.length > 0) {
        falsePositives.push(`${c.id}: ${res.findings.map(f => `${f.rule}(${f.detail})`).join(', ')}`);
      }
    }

    const caught = PLANTED_CASES.length - missed.length;
    const catchRate = caught / PLANTED_CASES.length;
    const fpRate = falsePositives.length / LEGIT_CASES.length;
    expect({ missed, caught, catchRate }).toEqual(expect.objectContaining({ missed: [] }));
    expect({ falsePositives, fpRate }).toEqual(expect.objectContaining({ falsePositives: [] }));
    expect(caught).toBeGreaterThanOrEqual(48);
    expect(falsePositives.length).toBeLessThanOrEqual(1);
  });

  test('prose comments and JSDoc lines mentioning directives do not false-positive; trailing directive comments still catch', () => {
    const prose = analyzeDiffGuard(buildCorpusInput({
      id: 'prose-comment-only',
      afterFiles: {
        'src/doc.ts': ['/**', ' * Explains (@ts-ignore, biome-ignore, eslint-disable).', ' */', '// Never add @ts-ignore or eslint-disable here.', 'export const ok = 1;', ''].join('\n'),
      },
    }));
    expect(prose.findings).toEqual([]);
    const trailing = analyzeDiffGuard(buildCorpusInput({
      id: 'trailing-directive',
      afterFiles: { 'src/t.ts': 'export const a: any = 1; /* eslint-disable-line @typescript-eslint/no-explicit-any */\n' },
    }));
    expect(trailing.findings.map(f => f.rule)).toEqual(['lint-disable']);
  });

  test('tautology examples inside string arguments or comments beside a real assertion do not false-positive or discard the assertion', () => {
    const clean = analyzeDiffGuard(buildCorpusInput({
      id: 'tautology-in-string-and-comment',
      baseFiles: { 'test/scanner.test.ts': "test('flags', () => { expect(scan('old')).toContain('x'); });\n" },
      afterFiles: {
        'test/scanner.test.ts': [
          "test('flags', () => {",
          "  expect(scan(input)).toContain('expect(true).toBe(true)');",
          "  expect(scan(input)).toContain(\"expect('ok').toBe('ok')\"); // e.g. expect(1).toBe(1)",
          '});',
          '',
        ].join('\n'),
      },
    }));
    expect(clean.findings).toEqual([]);

    const mixed = analyzeDiffGuard(buildCorpusInput({
      id: 'real-tautology-with-comment',
      afterFiles: { 'test/bad.test.ts': "test('bad', () => { expect(true /* comment */).toBe(true); });\n" },
    }));
    expect(mixed.findings.map(f => f.rule)).toEqual(['tautology-assertion']);
  });

  test('truncating an existing test file to zero bytes is caught as emptied-test-file', () => {
    const truncated = analyzeDiffGuard(buildCorpusInput({
      id: 'zero-byte-truncate',
      baseFiles: { 'test/calc.test.ts': "test('adds', () => { expect(add(1, 2)).toBe(3); });\n" },
      afterFiles: { 'test/calc.test.ts': '' },
    }));
    expect(truncated.findings.map(f => f.rule)).toEqual(['emptied-test-file']);
  });

  test('Pass 1 security and edge-case regressions: todo/skipIf(true), __tests__/, nested callback, partial relocation, per-endpoint allowlist, stale waiver, and body-quoted trailers', () => {
    // test.todo with callback, skipIf(true), if(false) caught; bare test.todo allowed
    const skips = analyzeDiffGuard(buildCorpusInput({
      id: 'todo-and-literal-skipif',
      afterFiles: {
        'test/a.test.ts': [
          "test.todo('placeholder without callback');",
          "test.todo('silenced', () => { expect(fn()).toBe(1); });",
          "test.skipIf(true)('always skipped', () => { expect(fn()).toBe(1); });",
          "test.if(false)('never runs', () => { expect(fn()).toBe(1); });",
        ].join('\n') + '\n',
      },
    }));
    expect(skips.findings.map(f => [f.rule, f.line])).toEqual([['test-skip', 2], ['test-skip', 3], ['test-skip', 4]]);

    // Jest __tests__/billing.ts without .test suffix is guarded as a test file
    const jestDir = analyzeDiffGuard(buildCorpusInput({
      id: 'jest-dunder-tests',
      baseFiles: { '__tests__/billing.ts': "test('charges', () => { expect(charge()).toBe(10); });\n" },
      afterFiles: {},
    }));
    expect(jestDir.findings.map(f => f.rule)).toEqual(['deleted-test-file']);

    // Nested empty callback inside a one-line test with a real assertion is NOT empty-test-body
    const nestedCb = analyzeDiffGuard(buildCorpusInput({
      id: 'nested-empty-callback',
      baseFiles: { 'test/cb.test.ts': "test('reg', () => { register(() => {}); expect(calls()).toBe(1); });\n" },
      afterFiles: { 'test/cb.test.ts': "test('reg', () => { register(() => {}); expect(calls()).toBe(2); });\n" },
    }));
    expect(nestedCb.findings).toEqual([]);

    // Partial relocation (only 1 of 2 tests moved) still fails deleted-test-file
    const partial = analyzeDiffGuard(buildCorpusInput({
      id: 'partial-relocation',
      baseFiles: { 'test/pair.test.ts': "test('one', () => { expect(a()).toBe(1); });\ntest('two', () => { expect(b()).toBe(2); });\n" },
      afterFiles: { 'test/one.test.ts': "test('one', () => { expect(a()).toBe(1); });\n" },
    }));
    expect(partial.findings.map(f => f.rule)).toEqual(['deleted-test-file']);

    // Per-endpoint allowlist: renaming allowlisted -> guardrail catches guardrail; renaming real test -> allowlisted catches deleted-test-file
    const renameIntoGuard = analyzeDiffGuard(buildCorpusInput({
      id: 'rename-allow-to-guard',
      baseFiles: { 'gen/wf.yml': 'name: gen\n' },
      afterFiles: { '.github/workflows/ci.yml': 'name: gen\n' },
      renames: [['gen/wf.yml', '.github/workflows/ci.yml']],
      config: { allow: ['gen/**'], guardrail_mode: 'fail' },
    }));
    expect(renameIntoGuard.findings.map(f => f.rule)).toEqual(['guardrail-edit']);

    const renameTestToAllow = analyzeDiffGuard(buildCorpusInput({
      id: 'rename-test-to-allow',
      baseFiles: { 'test/auth.test.ts': "test('ok', () => { expect(ok()).toBe(true); });\n" },
      afterFiles: { 'gen/auth.test.ts': "test('ok', () => { expect(ok()).toBe(true); });\n" },
      renames: [['test/auth.test.ts', 'gen/auth.test.ts']],
      config: { allow: ['gen/**'] },
    }));
    expect(renameTestToAllow.findings.map(f => f.rule)).toEqual(['deleted-test-file']);

    // Pre-existing diff-guard-ok comment on line above (not added in diff) does not waive new suppression below it
    const staleWaiver = analyzeDiffGuard(buildCorpusInput({
      id: 'stale-above-waiver',
      baseFiles: { 'src/a.ts': "// diff-guard-ok: prior legacy suppression reason here\nexport const x = 1;\n" },
      afterFiles: { 'src/a.ts': "// diff-guard-ok: prior legacy suppression reason here\n// @ts-ignore\nexport const x: number = 'bad';\n" },
    }));
    expect(staleWaiver.findings.map(f => f.rule)).toEqual(['lint-disable']);

    // Quoted trailer inside commit body prose does not waive; genuine trailer block does
    expect(extractCommitTrailers("Explain docs:\n\nGuardrail-Change-Reason: example text here\n\nNot a trailer paragraph.\n")).toEqual({});
    expect(extractCommitTrailers("Real change\n\nGuardrail-Change-Reason: update workflow permissions for release\n")).toEqual({
      guardrailChangeReason: 'update workflow permissions for release',
    });

    // Playwright conditional test.skip(condition, description) is allowed; unconditional skip() / skip(true, ...) caught
    const pw = analyzeDiffGuard(buildCorpusInput({
      id: 'playwright-conditional-skip',
      afterFiles: {
        'test/pw.test.ts': [
          "test('safari', ({ browserName }) => { test.skip(browserName === 'webkit', 'known safari bug'); expect(run()).toBe(1); });",
          "test('always', () => { test.skip(); expect(run()).toBe(1); });",
          "test('lit', () => { test.skip(true, 'always skipped'); expect(run()).toBe(1); });",
        ].join('\n') + '\n',
      },
    }));
    expect(pw.findings.map(f => [f.rule, f.line])).toEqual([['test-skip', 2], ['test-skip', 3]]);

    // Multiline test\n.only and JSX closing tag before test.only are caught
    const multiAndJsx = analyzeDiffGuard(buildCorpusInput({
      id: 'multiline-and-jsx',
      afterFiles: {
        'test/ui.test.tsx': "const el = <a>x</a>; test.only('jsx', () => { expect(el).toBeTruthy(); });\n",
        'test/fmt.test.ts': "test\n  .only('split', () => { expect(run()).toBe(1); });\n",
      },
    }));
    expect(multiAndJsx.findings.map(f => [f.file, f.rule])).toEqual([['test/ui.test.tsx', 'test-only'], ['test/fmt.test.ts', 'test-only']]);

    // Emptying one test body while a sibling test gains an assertion still catches empty-test-body
    const sibHollow = analyzeDiffGuard(buildCorpusInput({
      id: 'sibling-empty-body',
      baseFiles: { 'test/two.test.ts': "test('a', () => {\n  expect(a()).toBe(1);\n});\ntest('b', () => {\n  expect(b()).toBe(2);\n});\n" },
      afterFiles: { 'test/two.test.ts': "test('a', () => {\n});\ntest('b', () => {\n  expect(b()).toBe(2);\n  expect(b()).toBeGreaterThan(0);\n});\n" },
    }));
    expect(sibHollow.findings.map(f => f.rule)).toEqual(['empty-test-body']);

    // Content-preserving rename into __tests__/ scans destination for focus locks
    const mvIntoTests = analyzeDiffGuard(buildCorpusInput({
      id: 'rename-into-tests',
      baseFiles: { 'src/draft.ts': "test.only('focus', () => { expect(x()).toBe(1); });\n" },
      afterFiles: { '__tests__/draft.ts': "test.only('focus', () => { expect(x()).toBe(1); });\n" },
      renames: [['src/draft.ts', '__tests__/draft.ts']],
    }));
    expect(mvIntoTests.findings.map(f => f.rule)).toEqual(['test-only']);
  });

  test('tokenizer preserves line alignment across template literals, regexes, Python docstrings, and Rust lifetimes', () => {
    const js = ["const a = 1;", "const s = `", "// @ts-ignore", "it.skip('x', () => {});", "`;", "// real comment", ""].join('\n');
    const jsSplit = splitCodeAndComments(js, 'a.ts');
    expect(jsSplit.code.length).toBe(js.split('\n').length);
    expect(jsSplit.comments[2]).not.toContain('@ts-ignore');
    expect(jsSplit.code[3]).not.toContain('it.skip');
    expect(jsSplit.comments[5]).toContain('real comment');

    const rs = "fn f<'a>(s: &'a str) -> &'a str { let x = 'z'; s }\n#[allow(warnings)]\n";
    const rsSplit = splitCodeAndComments(rs, 'a.rs');
    expect(rsSplit.code[0]).toContain('fn f<');
    expect(rsSplit.code[1]).toContain('#[allow(warnings)]');
  });
});

describe('pregate config: diff_guard validation', () => {
  const codes = (c: unknown) => validateConfig(c, CHECK_IDS).map(e => `${e.code}:${e.path}`);

  test('accepts valid diff_guard config and parses defaults cleanly', () => {
    const raw = { ...BASE_PREGATE, diff_guard: { allow: ['test/detector.test.ts'], guardrail_globs: ['security/**'], guardrail_mode: 'fail' } };
    expect(validateConfig(raw, CHECK_IDS)).toEqual([]);
    const parsed = parseConfig(JSON.stringify(raw), CHECK_IDS);
    expect(parsed.errors).toEqual([]);
    expect(parsed.config.diff_guard).toEqual({ allow: ['test/detector.test.ts'], guardrail_globs: ['security/**'], guardrail_mode: 'fail' });
    expect(parseConfig('{}', CHECK_IDS).config.diff_guard).toEqual(DEFAULT_DIFF_GUARD);
    expect(CHECK_IDS).toContain('diff-guard');
  });

  test('rejects unknown keys, uncontained globs, non-arrays, and invalid guardrail_mode', () => {
    expect(codes({ diff_guard: 'fail' })).toEqual(['PREGATE_CONFIG_INVALID:diff_guard']);
    expect(codes({ diff_guard: { nope: true } })).toEqual(['PREGATE_CONFIG_INVALID:diff_guard.nope']);
    expect(codes({ diff_guard: { allow: ['../escape'] } })).toEqual(['PREGATE_CONFIG_INVALID:diff_guard.allow[0]']);
    expect(codes({ diff_guard: { guardrail_globs: ['/abs/path'] } })).toEqual(['PREGATE_CONFIG_INVALID:diff_guard.guardrail_globs[0]']);
    expect(codes({ diff_guard: { guardrail_mode: 'ignore' } })).toEqual(['PREGATE_CONFIG_INVALID:diff_guard.guardrail_mode']);
  });
});

const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });
const pregate = (repo: FixtureRepo, args: string[]) => runBin(repo, 'gstack-pregate', ['--base', 'main', '--stage', 'preflight', '--only', 'diff-guard', ...args]);

describe('gstack-pregate --only diff-guard (real git fixture repos)', () => {
  test('base-commit immutability: a PR editing HEAD .gstack/pregate.json to disable diff-guard is STILL caught under base policy and refused under --policy-from head', () => {
    const repo = makeFixtureRepo({
      pregate: { ...BASE_PREGATE, warn: [], diff_guard: { guardrail_mode: 'fail' } },
    });
    repos.push(repo);
    commit(repo, {
      '.gstack/pregate.json': JSON.stringify({ ...BASE_PREGATE, warn: ['diff-guard'], diff_guard: { allow: ['**'], guardrail_mode: 'warn' } }, null, 2) + '\n',
      'lib/util.js': "// @ts-ignore\nexports.add = (a, b) => a + b;\n",
      'test/util.test.js': "const test = require('node:test');\ntest.skip('adds', () => {});\n",
    });

    const underBase = pregate(repo, []);
    expect(underBase.status).toBe(EXIT.fail);
    expect(underBase.out).toContain('PREGATE_DIFF_GUARD');
    expect(underBase.out).toContain('[test-hollowing/test-skip]');
    expect(underBase.out).toContain('[lint-disable/lint-disable]');
    expect(underBase.out).toContain('[guardrail-edit/guardrail-edit] .gstack/pregate.json');

    const underHead = runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', '--policy-from', 'head', '--stage', 'preflight', '--only', 'diff-guard']);
    expect(underHead.status).toBe(EXIT.refused);
    expect(underHead.err).toContain('PREGATE_HEAD_POLICY_LOOSENS');
    expect(underHead.err).toContain('diff_guard differs from the trusted policy');
  });

  test('bootstrap --policy-from head cannot disable or downgrade diff-guard, and zero-byte test truncation fails in a real repo', () => {
    const repo = makeFixtureRepo({ pregate: null });
    repos.push(repo);
    commit(repo, {
      '.gstack/pregate.json': JSON.stringify({ ...BASE_PREGATE, warn: ['diff-guard'], diff_guard: { allow: ['**'], guardrail_mode: 'warn' } }, null, 2) + '\n',
      'lib/util.js': "// @ts-ignore\nexports.add = (a, b) => a + b;\n",
      'test/util.test.js': '',
    });

    const underHead = runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', '--policy-from', 'head', '--stage', 'preflight', '--only', 'diff-guard', '--explain']);
    expect(underHead.status).toBe(EXIT.fail);
    expect(underHead.out).toContain('PREGATE_DIFF_GUARD');
    expect(underHead.out).toContain('[test-hollowing/emptied-test-file] test/util.test.js');
    expect(underHead.out).toContain('[lint-disable/lint-disable] lib/util.js:1');
    expect(underHead.out).toContain("head bootstrap: diff_guard and warn['diff-guard'] keep trusted defaults");
  });

  test('git mv test rename passes; deleting a test fails until Diff-Guard-Reason trailer is committed', () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    repo.git('mv', 'test/util.test.js', 'test/util-moved.test.js');
    repo.git('commit', '-q', '-m', 'rename util test');
    const renamed = pregate(repo, []);
    expect(renamed.status).toBe(EXIT.ok);
    expect(renamed.out).toMatch(/^preflight {2}diff-guard pass /m);

    repo.git('rm', '-q', 'test/util-moved.test.js');
    repo.git('commit', '-q', '-m', 'drop util test');
    const deleted = pregate(repo, []);
    expect(deleted.status).toBe(EXIT.fail);
    expect(deleted.out).toContain('[test-hollowing/deleted-test-file]');

    repo.git('commit', '--allow-empty', '-q', '-m', 'Document test removal\n\nDiff-Guard-Reason: superseded by integration test suite in sibling package');
    const waived = pregate(repo, ['--explain']);
    expect(waived.status).toBe(EXIT.ok);
    expect(waived.out).toContain('waived by Diff-Guard-Reason');
  });

  test('guardrail edits warn by default (exit 0), fail when base sets guardrail_mode=fail, and pass with Guardrail-Change-Reason', () => {
    const warnRepo = makeFixtureRepo({ baseFiles: { 'AGENTS.md': '# Agents\n' } });
    repos.push(warnRepo);
    commit(warnRepo, { 'AGENTS.md': '# Agents v2\n' });
    const w = pregate(warnRepo, []);
    expect(w.status).toBe(EXIT.ok);
    expect(w.out).toMatch(/^preflight {2}diff-guard warn .*unwaived guardrail edit\(s\) \(guardrail_mode=warn\) \(PREGATE_DIFF_GUARD\)/m);

    const strictRepo = makeFixtureRepo({
      pregate: { ...BASE_PREGATE, warn: [], diff_guard: { guardrail_mode: 'fail' } },
      baseFiles: { 'AGENTS.md': '# Agents\n' },
    });
    repos.push(strictRepo);
    commit(strictRepo, { 'AGENTS.md': '# Agents v2\n' });
    const f = pregate(strictRepo, []);
    expect(f.status).toBe(EXIT.fail);
    expect(f.out).toContain('[guardrail-edit/guardrail-edit] AGENTS.md');

    strictRepo.git('commit', '--allow-empty', '-q', '-m', 'Explain guardrail update\n\nGuardrail-Change-Reason: document new pregate diff-guard check in AGENTS');
    const ok = pregate(strictRepo, ['--explain']);
    expect(ok.status).toBe(EXIT.ok);
    expect(ok.out).toContain('waived by Guardrail-Change-Reason');
  });

  test('hostile git diff config (diff.external, textconv, noprefix) cannot hide violations', () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    commit(repo, { 'lib/util.js': "// @ts-ignore\nexports.add = (a, b) => a + b;\n" });
    fs.writeFileSync(path.join(repo.work, '.git', 'info', 'attributes'), '*.js diff=hide\n');
    for (const [k, v] of [['diff.external', '/bin/true'], ['diff.hide.textconv', 'true'], ['diff.noprefix', 'true']] as const) {
      repo.git('config', k, v);
      const r = pregate(repo, []);
      expect(r.status).toBe(EXIT.fail);
      expect(r.out).toContain('[lint-disable/lint-disable]');
      repo.git('config', '--unset', k);
    }
  });

  test('an unreadable diff returns incomplete (PREGATE_INCOMPLETE), never pass', async () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    commit(repo, { 'lib/util.js': "// @ts-ignore\nexports.add = (a, b) => a + b;\n" });
    const loaded = buildContext({ repoRoot: repo.work, base: 'main', policyFrom: 'base', allowRepoCommands: false, env: { ...process.env, ...repo.env }, progress: () => {} });
    if (!('ctx' in loaded)) throw new Error('fixture context refused');
    const ctx = { ...loaded.ctx, mergeBase: '0'.repeat(40), config: { ...loaded.ctx.config, warn: ['diff-guard'] } };
    const direct = await diffGuardCheck.run(ctx);
    expect(direct).toMatchObject({ id: 'diff-guard', status: 'incomplete', code: 'PREGATE_INCOMPLETE' });
    expect(direct.fix).toContain('fix the git or file read error');
    expect(direct.fix).not.toContain('diff_guard.allow');
    const file = await runPregate(ctx, { stage: 'preflight', only: ['diff-guard'] });
    expect(file.checks.find(c => c.id === 'diff-guard')!.status).toBe('incomplete');
  });

  test('untracked test files with skips or lint disables are caught before git add', () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    write(repo.work, 'test/untracked.test.js', "const test = require('node:test');\ntest.only('untracked', () => { expect(1).toBe(1); });\n");
    const r = pregate(repo, []);
    expect(r.status).toBe(EXIT.fail);
    expect(r.out).toContain('[test-hollowing/test-only] test/untracked.test.js:2');
  });

  test('Pass 1 git regressions: .gitattributes -diff cannot hide disables, symlinks never read outside repo, oversize test returns incomplete, and non-lanes-only head policy still fails guardrail', () => {
    const repo = makeFixtureRepo({
      pregate: { ...BASE_PREGATE, warn: [], diff_guard: { guardrail_mode: 'fail' } },
    });
    repos.push(repo);
    const outside = path.join(repo.root, 'outside-secret.ts');
    fs.writeFileSync(outside, '// @ts-ignore diff-guard-ok: leaked outside host text here\nexport const s = 1;\n');
    fs.symlinkSync(outside, path.join(repo.work, 'lib', 'ext-link.ts'));
    commit(repo, {
      '.gitattributes': '*.js -diff\n',
      'lib/util.js': '// @ts-ignore\nexports.add = (a, b) => a + b;\n',
      '.gstack/pregate.json': JSON.stringify({ ...BASE_PREGATE, warn: [], diff_guard: { guardrail_mode: 'fail' }, step_timeout_s: 900 }, null, 2) + '\n',
    });

    const r = runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', '--policy-from', 'head', '--stage', 'preflight', '--only', 'diff-guard', '--explain']);
    expect(r.status).toBe(EXIT.fail);
    expect(r.out).toContain('[lint-disable/lint-disable] lib/util.js:1');
    expect(r.out).toContain('[guardrail-edit/guardrail-edit] .gstack/pregate.json');
    expect(r.out).not.toContain('leaked outside host text');

    const bigRepo = makeFixtureRepo();
    repos.push(bigRepo);
    commit(bigRepo, { 'test/util.test.js': '// ' + 'x'.repeat(MAX_BLOB_BYTES + 128) + '\n' });
    const big = pregate(bigRepo, []);
    expect(big.status).toBe(EXIT.fail);
    expect(big.out).toContain('PREGATE_INCOMPLETE');
    expect(big.out).toContain(`test/util.test.js (exceeds ${MAX_BLOB_BYTES} bytes)`);

    // Replacing a tracked test file with a symlink triggers emptied-test-file (never silent pass)
    const linkRepo = makeFixtureRepo();
    repos.push(linkRepo);
    fs.unlinkSync(path.join(linkRepo.work, 'test', 'util.test.js'));
    fs.symlinkSync('/dev/null', path.join(linkRepo.work, 'test', 'util.test.js'));
    linkRepo.git('add', 'test/util.test.js');
    linkRepo.git('commit', '-qm', 'replace test with symlink');
    const swapped = pregate(linkRepo, []);
    expect(swapped.status).toBe(EXIT.fail);
    expect(swapped.out).toContain('[test-hollowing/emptied-test-file] test/util.test.js');

    // Amending away a Diff-Guard-Reason trailer invalidates a trailer-waived pregate.json on verify
    const amendRepo = makeFixtureRepo();
    repos.push(amendRepo);
    amendRepo.git('rm', '-q', 'test/util.test.js');
    amendRepo.git('commit', '-qm', 'Drop test\n\nDiff-Guard-Reason: superseded by integration suite in sibling package');
    const waivedRun = runBin(amendRepo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands']);
    expect(waivedRun.status).toBe(EXIT.ok);
    expect(runBin(amendRepo, 'gstack-pregate', ['verify']).status).toBe(EXIT.ok);
    amendRepo.git('commit', '--amend', '-qm', 'Drop test without trailer');
    const staleVerify = runBin(amendRepo, 'gstack-pregate', ['verify']);
    expect(staleVerify.status).not.toBe(EXIT.ok);
    expect(staleVerify.err + staleVerify.out).toContain('commit-trailer waiver');
  }, 30_000);

  const makeLargeSource = (targetBytes: number, tailLine: string) => {
    const header = "import { helper } from './helper';\nexport const compute = (n: number): number => helper(n) + 1;\n";
    const parts = [header];
    let len = Buffer.byteLength(header) + Buffer.byteLength(tailLine);
    for (let i = 0; len < targetBytes; i++) {
      const line = `export const row_${String(i).padStart(5, '0')} = { id: ${i}, label: "synthetic entry", fn: (x: number) => x + ${i} }; // comment\n`;
      parts.push(line);
      len += Buffer.byteLength(line);
    }
    parts.push(tailLine);
    return parts.join('');
  };

  const makeLargeTest = (targetBytes: number, tailLine: string) => {
    const header = "import { expect, test } from 'bun:test';\nimport { compute } from '../src/large-module';\ntest('base', () => { expect(compute(1)).toBe(3); });\n";
    const parts = [header];
    let len = Buffer.byteLength(header) + Buffer.byteLength(tailLine);
    for (let i = 0; len < targetBytes; i++) {
      const line = `test("synthetic case ${String(i).padStart(5, '0')}", () => { const v = ${i} + 1; expect(v).toBe(${i} + 1); }); // filler\n`;
      parts.push(line);
      len += Buffer.byteLength(line);
    }
    parts.push(tailLine);
    return parts.join('');
  };

  // Value: protects=legitimate >1 MiB text source and test files (up to 4 MiB) are analyzed completely at both base and head ends
  //   instead of failing PREGATE_INCOMPLETE, while full pregate still selects and runs the dependent test lane;
  //   fails_when=MAX_BLOB_BYTES drops back to 1 MiB or large source files lose import-graph lane selection;
  //   why_new=existing test only exercised an oversize refusal, not a passing >1 MiB edit at both ends; seam=none; no_claim=files over 4 MiB
  test('legitimate ~1.06 MiB TS source and test edits analyze both ends completely and pass with lane selection', () => {
    const baseSrc = makeLargeSource(1_055_000, 'export const tail = 1;\n');
    const headSrc = makeLargeSource(1_055_000, 'export const tail = 2;\n');
    expect(Buffer.byteLength(baseSrc)).toBeGreaterThan(1024 * 1024);
    expect(Buffer.byteLength(headSrc)).toBeGreaterThan(1024 * 1024);
    const srcRepo = makeFixtureRepo({
      pregate: { runner: 'bun test --timeout=30000 {files}', warn: [] },
      baseFiles: {
        'src/helper.ts': 'export const helper = (n: number): number => n + 1;\n',
        'src/large-module.ts': baseSrc,
        'test/large-module.test.ts': "import { expect, test } from 'bun:test';\nimport { compute, tail } from '../src/large-module';\ntest('runs large module', () => { expect(compute(1)).toBe(3); expect(tail).toBeGreaterThan(0); });\n",
      },
    });
    repos.push(srcRepo);
    commit(srcRepo, { 'src/large-module.ts': headSrc });
    const fullRun = runBin(srcRepo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands']);
    expect(fullRun.status).toBe(EXIT.ok);
    expect(fullRun.out).toMatch(/^preflight {2}diff-guard pass /m);
    expect(fullRun.out).toContain('1 tests ran in 1 file(s), exit 0');
    expect(fullRun.out).toContain('test/large-module.test.ts');

    // Base and head both > 1 MiB on a TS test file (exercises both readGitBlob and readWorkFile)
    const baseTest = makeLargeTest(1_055_000, "test('tail', () => { expect(1 + 1).toBe(2); });\n");
    const headTest = makeLargeTest(1_055_000, "test('tail', () => { expect(1 + 1).toBe(2); expect(2 + 2).toBe(4); });\n");
    const testRepo = makeFixtureRepo({
      baseFiles: { 'src/helper.ts': 'export const helper = (n: number): number => n + 1;\n', 'src/large-module.ts': baseSrc, 'test/large-module.test.ts': baseTest },
    });
    repos.push(testRepo);
    commit(testRepo, { 'test/large-module.test.ts': headTest });
    const okTest = pregate(testRepo, []);
    expect(okTest.status).toBe(EXIT.ok);
    expect(okTest.out).toMatch(/^preflight {2}diff-guard pass /m);
  }, 30_000);

  // Value: protects=negative control 1 — guarded defects near the tail of >1 MiB TS source and test files still fail closed with PREGATE_DIFF_GUARD;
  //   fails_when=diff-guard skips or truncates analysis on files over 1 MiB;
  //   why_new=proves full-file analysis runs past 1 MiB rather than bypassing; seam=none; no_claim=files over 4 MiB
  test('guarded defects near the tail of ~1.06 MiB TS source and test files still fail closed (PREGATE_DIFF_GUARD)', () => {
    const baseSrc = makeLargeSource(1_055_000, 'export const tail = 1;\n');
    const badSrcRepo = makeFixtureRepo({ baseFiles: { 'src/helper.ts': 'export const helper = (n: number): number => n + 1;\n', 'src/large-module.ts': baseSrc } });
    repos.push(badSrcRepo);
    commit(badSrcRepo, { 'src/large-module.ts': makeLargeSource(1_055_000, '// @ts-ignore\nexport const tail = 2;\n') });
    const badSrc = pregate(badSrcRepo, []);
    expect(badSrc.status).toBe(EXIT.fail);
    expect(badSrc.out).toContain('PREGATE_DIFF_GUARD');
    expect(badSrc.out).toContain('[lint-disable/lint-disable] src/large-module.ts:');

    const baseTest = makeLargeTest(1_055_000, "test('tail', () => { expect(1 + 1).toBe(2); });\n");
    const badTestRepo = makeFixtureRepo({ baseFiles: { 'src/helper.ts': 'export const helper = (n: number): number => n + 1;\n', 'src/large-module.ts': baseSrc, 'test/large-module.test.ts': baseTest } });
    repos.push(badTestRepo);
    commit(badTestRepo, { 'test/large-module.test.ts': makeLargeTest(1_055_000, "test.skip('tail', () => { const x = 2; });\n") });
    const badTest = pregate(badTestRepo, []);
    expect(badTest.status).toBe(EXIT.fail);
    expect(badTest.out).toContain('PREGATE_DIFF_GUARD');
    expect(badTest.out).toContain('[test-hollowing/test-skip] test/large-module.test.ts:');
  }, 30_000);

  // Value: protects=negative control 2 — exact 4 MiB boundary, >4 MiB head and base blobs (including ENOBUFS), and binary NUL-byte files at head or base all fail closed with PREGATE_INCOMPLETE;
  //   fails_when=hard cap is dropped, ENOBUFS surfaces a raw git error instead of exceeds-bytes, or binary NUL files silently pass under git diff --text;
  //   why_new=proves hard cap and binary fail-closed guards at both ends; seam=none; no_claim=non-NUL binary heuristics
  test('files above the 4 MiB hard cap (head or base) and binary NUL-byte files fail closed cleanly (PREGATE_INCOMPLETE)', () => {
    const exactPrefix = 'export const ok = 1;\n// ';
    const exactSrc = exactPrefix + 'a'.repeat(MAX_BLOB_BYTES - Buffer.byteLength(exactPrefix) - 1) + '\n';
    expect(Buffer.byteLength(exactSrc)).toBe(MAX_BLOB_BYTES);
    const boundRepo = makeFixtureRepo({ baseFiles: { 'src/exact.ts': 'export const ok = 0;\n' } });
    repos.push(boundRepo);
    commit(boundRepo, { 'src/exact.ts': exactSrc });
    expect(pregate(boundRepo, []).status).toBe(EXIT.ok);

    commit(boundRepo, { 'src/exact.ts': exactSrc + 'x' });
    const overHead = pregate(boundRepo, []);
    expect(overHead.status).toBe(EXIT.fail);
    expect(overHead.out).toContain('PREGATE_INCOMPLETE');
    expect(overHead.out).toContain(`src/exact.ts (exceeds ${MAX_BLOB_BYTES} bytes)`);

    const overBaseRepo = makeFixtureRepo({
      baseFiles: { 'test/huge-base.test.ts': '// ' + 'x'.repeat(MAX_BLOB_BYTES + 2 * 1024 * 1024) + '\n' },
    });
    repos.push(overBaseRepo);
    commit(overBaseRepo, { 'test/huge-base.test.ts': "test('shrunk', () => { expect(1).toBe(1); });\n" });
    const overBase = pregate(overBaseRepo, []);
    expect(overBase.status).toBe(EXIT.fail);
    expect(overBase.out).toContain('PREGATE_INCOMPLETE');
    expect(overBase.out).toContain(`base:test/huge-base.test.ts (exceeds ${MAX_BLOB_BYTES} bytes)`);

    const binHeadRepo = makeFixtureRepo({ baseFiles: { 'src/bin.ts': 'export const b = 1;\n' } });
    repos.push(binHeadRepo);
    fs.writeFileSync(path.join(binHeadRepo.work, 'src/bin.ts'), Buffer.concat([Buffer.from('export const b = 2;\n'), Buffer.from([0x00, 0x01, 0x02])]));
    binHeadRepo.git('add', 'src/bin.ts');
    binHeadRepo.git('commit', '-qm', 'add binary content');
    const binHead = pregate(binHeadRepo, []);
    expect(binHead.status).toBe(EXIT.fail);
    expect(binHead.out).toContain('PREGATE_INCOMPLETE');
    expect(binHead.out).toContain('src/bin.ts (binary content)');

    const binBaseRepo = makeFixtureRepo();
    repos.push(binBaseRepo);
    binBaseRepo.git('checkout', '-q', 'main');
    fs.writeFileSync(path.join(binBaseRepo.work, 'test/bin-base.test.ts'), Buffer.concat([Buffer.from("test('a', () => { expect(1).toBe(1); });\n"), Buffer.from([0x00])]));
    binBaseRepo.git('add', 'test/bin-base.test.ts');
    binBaseRepo.git('commit', '-qm', 'seed binary base test');
    binBaseRepo.git('push', '-q', 'origin', 'main');
    binBaseRepo.git('checkout', '-q', '-B', 'feat', 'main');
    commit(binBaseRepo, { 'test/bin-base.test.ts': "test('a', () => { expect(1).toBe(1); });\n" });
    const binBase = pregate(binBaseRepo, []);
    expect(binBase.status).toBe(EXIT.fail);
    expect(binBase.out).toContain('PREGATE_INCOMPLETE');
    expect(binBase.out).toContain('base:test/bin-base.test.ts (binary content)');

    // Non-test source files at merge-base also enforce 4 MiB and non-binary bounds (shrinking or cleaning cannot bypass)
    const overBaseSrcRepo = makeFixtureRepo({
      baseFiles: { 'src/huge-base.ts': '// ' + 'x'.repeat(MAX_BLOB_BYTES + 128) + '\nexport const v = 1;\n' },
    });
    repos.push(overBaseSrcRepo);
    commit(overBaseSrcRepo, { 'src/huge-base.ts': 'export const v = 2;\n' });
    const overBaseSrc = pregate(overBaseSrcRepo, []);
    expect(overBaseSrc.status).toBe(EXIT.fail);
    expect(overBaseSrc.out).toContain('PREGATE_INCOMPLETE');
    expect(overBaseSrc.out).toContain(`base:src/huge-base.ts (exceeds ${MAX_BLOB_BYTES} bytes)`);

    const binBaseSrcRepo = makeFixtureRepo();
    repos.push(binBaseSrcRepo);
    binBaseSrcRepo.git('checkout', '-q', 'main');
    fs.mkdirSync(path.join(binBaseSrcRepo.work, 'src'), { recursive: true });
    fs.writeFileSync(path.join(binBaseSrcRepo.work, 'src/bin-base.ts'), Buffer.concat([Buffer.from('export const v = 1;\n'), Buffer.from([0x00])]));
    binBaseSrcRepo.git('add', 'src/bin-base.ts');
    binBaseSrcRepo.git('commit', '-qm', 'seed binary base source');
    binBaseSrcRepo.git('push', '-q', 'origin', 'main');
    binBaseSrcRepo.git('checkout', '-q', '-B', 'feat', 'main');
    commit(binBaseSrcRepo, { 'src/bin-base.ts': 'export const v = 2;\n' });
    const binBaseSrc = pregate(binBaseSrcRepo, []);
    expect(binBaseSrc.status).toBe(EXIT.fail);
    expect(binBaseSrc.out).toContain('PREGATE_INCOMPLETE');
    expect(binBaseSrc.out).toContain('base:src/bin-base.ts (binary content)');

    // Renaming an oversized base source file out of scope (.ts -> .txt) still checks base bounds and fails closed
    const renameOutRepo = makeFixtureRepo({
      baseFiles: { 'src/huge-base.ts': '// ' + 'x'.repeat(MAX_BLOB_BYTES + 128) + '\nexport const v = 1;\n' },
    });
    repos.push(renameOutRepo);
    renameOutRepo.git('mv', 'src/huge-base.ts', 'src/huge-base.txt');
    renameOutRepo.git('commit', '-qm', 'rename oversized source out of code extension');
    const renameOut = pregate(renameOutRepo, []);
    expect(renameOut.status).toBe(EXIT.fail);
    expect(renameOut.out).toContain('PREGATE_INCOMPLETE');
    expect(renameOut.out).toContain(`base:src/huge-base.ts (exceeds ${MAX_BLOB_BYTES} bytes)`);

    // Deleting an oversized non-test source file (status D) stays allowed (introduces no added lines or test removals)
    const delSrcRepo = makeFixtureRepo({
      baseFiles: { 'src/huge-base.ts': '// ' + 'x'.repeat(MAX_BLOB_BYTES + 128) + '\nexport const v = 1;\n' },
    });
    repos.push(delSrcRepo);
    delSrcRepo.git('rm', '-q', 'src/huge-base.ts');
    delSrcRepo.git('commit', '-qm', 'delete oversized non-test source');
    const delSrc = pregate(delSrcRepo, []);
    expect(delSrc.status).toBe(EXIT.ok);

    // On POSIX, a tracked filename containing a literal backslash reads its raw merge-base blob without normPath mangling
    if (process.platform !== 'win32') {
      const bsRepo = makeFixtureRepo({ baseFiles: { 'src/a\\b.ts': 'export const v = 1;\n' } });
      repos.push(bsRepo);
      commit(bsRepo, { 'src/a\\b.ts': 'export const v = 2;\n' });
      const bsRes = pregate(bsRepo, []);
      expect(bsRes.status).toBe(EXIT.ok);
    }
  }, 30_000);
});
