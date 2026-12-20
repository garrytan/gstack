import { afterEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  EDIT_EXIT,
  EDIT_VERDICT_OUT_REL,
  evaluateEditAdmission,
  formatEditVerdictLine,
  isForbiddenOutPath,
  makeEditVerdict,
  verifyEditVerdict,
  type FocusedEditVerdictV1,
} from '../lib/pregate/edit-verdict';
import { BASE_PREGATE, BIN, cleanup, commit, makeFixtureRepo, runBin, write, type FixtureRepo } from './helpers/pregate-fixture';

const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

const firstLine = (out: string) => out.split(/\r?\n/).find(Boolean) ?? '';
const readVerdict = (repo: FixtureRepo): FocusedEditVerdictV1 =>
  JSON.parse(fs.readFileSync(path.join(repo.work, EDIT_VERDICT_OUT_REL), 'utf8'));

describe('edit-verdict admission and anti-bypass invariants', () => {
  const TREE = 'a'.repeat(40);
  const OTHER_TREE = 'b'.repeat(40);

  test('formatEditVerdictLine emits exact machine-parseable summary line with ship_gate=no', () => {
    const v = makeEditVerdict('PASS_FOCUSED', 'ok', {
      tree_sha: TREE, elapsed_s: 1.4, tests_ran: 2, tests_selected: 2, unmapped: 0, guards_passed: 3, guards_total: 3,
    });
    expect(formatEditVerdictLine(v)).toBe(
      `EDIT_VERDICT: PASS_FOCUSED reason=ok tree=${TREE.slice(0, 12)} elapsed_s=1.4 tests=2/2 unmapped=0 guards=3/3 ship_gate=no`,
    );
  });

  test('TARGETED_MAPPED_BUDGET_GREEN allowed ONLY when budget_exceeded with unmapped===0 on exact HEAD^{tree}', () => {
    const budgetVerdict = makeEditVerdict('UNKNOWN_INCOMPLETE', 'budget_exceeded', {
      tree_sha: TREE, unmapped: 0, unmapped_files: [], selected_tests: ['test/a.test.ts', 'test/b.test.ts'],
      tests_ran: 1, tests_selected: 2, tests_timed_out: 1, guards_passed: 2, guards_total: 2,
    });
    expect(evaluateEditAdmission(budgetVerdict, {
      currentHeadTree: TREE, currentWtree: TREE,
      targetedRun: { tree_sha: TREE, passed_files: ['test/a.test.ts', 'test/b.test.ts'], failed: 0 },
    })).toEqual({ admitted: true, kind: 'TARGETED_MAPPED_BUDGET_GREEN', exit_code: 0 });

    expect(evaluateEditAdmission(budgetVerdict, {
      currentHeadTree: TREE, currentWtree: TREE,
      targetedRun: { tree_sha: TREE, passed_files: ['test/a.test.ts'], failed: 0 },
    })).toEqual({ admitted: false, kind: 'UNKNOWN_INCOMPLETE', reason: 'budget_exceeded', exit_code: 3 });

    expect(evaluateEditAdmission(budgetVerdict, {
      currentHeadTree: TREE, currentWtree: TREE,
      targetedRun: { tree_sha: OTHER_TREE, passed_files: ['test/a.test.ts', 'test/b.test.ts'], failed: 0 },
    })).toEqual({ admitted: false, kind: 'UNKNOWN_INCOMPLETE', reason: 'budget_exceeded', exit_code: 3 });

    const guardBudget = { ...budgetVerdict, guards_passed: 1, guards_total: 2 };
    expect(evaluateEditAdmission(guardBudget, {
      currentHeadTree: TREE, currentWtree: TREE,
      targetedRun: { tree_sha: TREE, passed_files: ['test/a.test.ts', 'test/b.test.ts'], failed: 0 },
    })).toEqual({ admitted: false, kind: 'UNKNOWN_INCOMPLETE', reason: 'budget_exceeded', exit_code: 3 });
  });

  test('anti-bypass: mapped targeted tests NEVER clear an unmapped file, deps_missing, or zero_tests_on_code_diff', () => {
    const unmappedVerdict = makeEditVerdict('UNKNOWN_INCOMPLETE', 'unmapped_files', {
      tree_sha: TREE, unmapped: 1, unmapped_files: ['lib/orphan.ts'], selected_tests: ['test/util.test.ts'],
      tests_ran: 1, tests_selected: 1, guards_passed: 1, guards_total: 1,
    });
    expect(evaluateEditAdmission(unmappedVerdict, {
      currentHeadTree: TREE, currentWtree: TREE,
      targetedRun: { tree_sha: TREE, passed_files: ['test/util.test.ts'], failed: 0 },
    })).toEqual({ admitted: false, kind: 'UNKNOWN_INCOMPLETE', reason: 'unmapped_files', exit_code: 3 });

    const tamperedBudget = { ...unmappedVerdict, reason: 'budget_exceeded' as const };
    expect(evaluateEditAdmission(tamperedBudget, {
      currentHeadTree: TREE, currentWtree: TREE,
      targetedRun: { tree_sha: TREE, passed_files: ['test/util.test.ts'], failed: 0 },
    })).toEqual({ admitted: false, kind: 'UNKNOWN_INCOMPLETE', reason: 'budget_exceeded', exit_code: 3 });

    for (const reason of ['deps_missing', 'zero_tests_on_code_diff'] as const) {
      const v = makeEditVerdict('UNKNOWN_INCOMPLETE', reason, {
        tree_sha: TREE, unmapped: 0, selected_tests: ['test/util.test.ts'], guards_passed: 1, guards_total: 1,
      });
      expect(evaluateEditAdmission(v, {
        currentHeadTree: TREE, currentWtree: TREE,
        targetedRun: { tree_sha: TREE, passed_files: ['test/util.test.ts'], failed: 0 },
      })).toEqual({ admitted: false, kind: 'UNKNOWN_INCOMPLETE', reason, exit_code: 3 });
    }

    expect(evaluateEditAdmission(unmappedVerdict, {
      currentHeadTree: TREE, currentWtree: TREE,
      unmappedCoverage: {
        tree_sha: TREE,
        file_to_tests: { 'lib/orphan.ts': ['test/orphan.test.ts'] },
        passed_files: ['test/orphan.test.ts', 'test/util.test.ts'],
        failed: 0,
      },
    })).toEqual({ admitted: true, kind: 'EXPLICIT_COVERAGE_GREEN', exit_code: 0 });

    const twoUnmapped = { ...unmappedVerdict, unmapped: 2, unmapped_files: ['lib/orphan.ts', 'lib/extra.ts'] };
    expect(evaluateEditAdmission(twoUnmapped, {
      currentHeadTree: TREE, currentWtree: TREE,
      unmappedCoverage: {
        tree_sha: TREE,
        file_to_tests: { 'lib/orphan.ts': ['test/orphan.test.ts'] },
        passed_files: ['test/orphan.test.ts', 'test/util.test.ts'],
        failed: 0,
      },
    })).toEqual({ admitted: false, kind: 'UNKNOWN_INCOMPLETE', reason: 'unmapped_files', exit_code: 3 });

    expect(evaluateEditAdmission(unmappedVerdict, {
      currentHeadTree: TREE, currentWtree: TREE, ciGreen: { tree_sha: TREE },
    })).toEqual({ admitted: true, kind: 'CI_GREEN', exit_code: 0 });
  });

  test('exact-tree mismatch and tampered PASS_FOCUSED verdicts are refused', () => {
    const pass = makeEditVerdict('PASS_FOCUSED', 'ok', {
      tree_sha: TREE, tests_ran: 1, tests_selected: 1, guards_passed: 1, guards_total: 1,
    });
    expect(evaluateEditAdmission(pass, { currentHeadTree: OTHER_TREE, currentWtree: OTHER_TREE })).toEqual({
      admitted: false, kind: 'STALE_TREE', reason: 'tree_mismatch', exit_code: 4,
    });
    expect(evaluateEditAdmission(pass, { currentHeadTree: TREE, currentWtree: OTHER_TREE })).toEqual({
      admitted: false, kind: 'STALE_TREE', reason: 'tree_mismatch', exit_code: 4,
    });
    expect(evaluateEditAdmission({ ...pass, unmapped: 1 }, { currentHeadTree: TREE, currentWtree: TREE }).admitted).toBe(false);
    expect(evaluateEditAdmission({ ...pass, tests_skipped: 1 }, { currentHeadTree: TREE, currentWtree: TREE }).admitted).toBe(false);
    expect(isForbiddenOutPath('/repo', '/repo/.gstack/tmp/pregate.json')).toBe(true);
    expect(isForbiddenOutPath('/repo', '/repo/.gstack/tmp/edit-verdict.json')).toBe(false);
  });
});

describe.skipIf(process.platform === 'win32')('gstack-pregate edit-check CLI contract (exit codes 0..4)', () => {
  test('exit 0 PASS_FOCUSED on mapped code edit + guard and on docs-only edit, never touching pregate.json', () => {
    const repo = makeFixtureRepo({
      pregate: {
        ...BASE_PREGATE,
        guards: [{ id: 'syntax', when: ['lib/**/*.js'], command: 'node --check lib/util.js' }],
      },
    });
    repos.push(repo);
    const sentinel = JSON.stringify({ sentinel: 'must-stay-untouched' }) + '\n';
    write(repo.work, '.gstack/tmp/pregate.json', sentinel);
    commit(repo, { 'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n' }, 'edit util');
    const headTree = repo.git('rev-parse', 'HEAD^{tree}');

    const r = runBin(repo, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(r.status).toBe(EDIT_EXIT.PASS_FOCUSED);
    expect(firstLine(r.out)).toMatch(
      new RegExp(`^EDIT_VERDICT: PASS_FOCUSED reason=ok tree=${headTree.slice(0, 12)} elapsed_s=\\d+(?:\\.\\d+)? tests=1/1 unmapped=0 guards=1/1 ship_gate=no$`),
    );

    const verdict = readVerdict(repo);
    expect(verdict.schema_version).toBe(1);
    expect(verdict.state).toBe('PASS_FOCUSED');
    expect(verdict.ship_gate).toBe(false);
    expect(verdict.tree_sha).toBe(headTree);
    expect(verdict.unmapped).toBe(0);
    expect(verdict.tests_ran).toBe(1);
    expect(verdict.tests_selected).toBe(1);
    expect(verdict.guards_passed).toBe(1);
    expect(verdict.guards_total).toBe(1);
    expect(fs.readFileSync(path.join(repo.work, '.gstack/tmp/pregate.json'), 'utf8')).toBe(sentinel);
    // Removing pregate.json proves edit-verdict.json alone NEVER satisfies `gstack-pregate verify`
    fs.unlinkSync(path.join(repo.work, '.gstack/tmp/pregate.json'));
    expect(runBin(repo, 'gstack-pregate', ['verify', '--base', 'main']).status).not.toBe(0);

    const vOk = runBin(repo, 'gstack-pregate', ['edit-check', '--verify']);
    expect(vOk.status).toBe(EDIT_EXIT.PASS_FOCUSED);
    expect(firstLine(vOk.out)).toContain('EDIT_VERDICT: PASS_FOCUSED');

    // Pure docs-only edit also passes with reason=docs_only
    const docsRepo = makeFixtureRepo();
    repos.push(docsRepo);
    commit(docsRepo, { 'docs/README.md': '# updated docs\n' }, 'docs update');
    const dr = runBin(docsRepo, 'gstack-pregate', ['edit-check', '--base', 'main']);
    expect(dr.status).toBe(EDIT_EXIT.PASS_FOCUSED);
    expect(firstLine(dr.out)).toContain('EDIT_VERDICT: PASS_FOCUSED reason=docs_only');
    expect(fs.existsSync(path.join(docsRepo.work, '.gstack/tmp/pregate.json'))).toBe(false);
  }, 60_000);

  test('exit 1 FAIL_FOCUSED on failing guard, stale generated doc, and failing test with first failing case + 1-line repro', () => {
    const repo = makeFixtureRepo({
      pregate: {
        ...BASE_PREGATE,
        guards: [{ id: 'syntax', when: ['lib/**/*.js'], command: 'node -e "console.error(\'boom guard\'); process.exit(1)"' }],
      },
    });
    repos.push(repo);
    commit(repo, { 'lib/util.js': 'exports.add = (a, b) => a - b;\n' }, 'break util');

    const guardFail = runBin(repo, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(guardFail.status).toBe(EDIT_EXIT.FAIL_FOCUSED);
    expect(firstLine(guardFail.out)).toContain('EDIT_VERDICT: FAIL_FOCUSED reason=guard_failed');
    expect(guardFail.out).toContain('FIRST_FAILURE: guard syntax:');
    expect(guardFail.out).toContain('REPRO: ');
    expect(fs.existsSync(path.join(repo.work, '.gstack/tmp/pregate.json'))).toBe(false);

    // Stale generated file (src/version.js changed without regenerating generated/digest.md)
    const staleDocRepo = makeFixtureRepo();
    repos.push(staleDocRepo);
    commit(staleDocRepo, { 'src/version.js': "module.exports = { VERSION: '2.0.0' };\n" }, 'stale generated doc');
    const regenFail = runBin(staleDocRepo, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(regenFail.status).toBe(EDIT_EXIT.FAIL_FOCUSED);
    expect(firstLine(regenFail.out)).toContain('EDIT_VERDICT: FAIL_FOCUSED reason=guard_failed');
    expect(regenFail.out).toContain('FIRST_FAILURE: guard regen:');

    // Failing unit test
    const repo2 = makeFixtureRepo();
    repos.push(repo2);
    commit(repo2, { 'lib/util.js': 'exports.add = (a, b) => a - b;\n' }, 'break util test');
    const testFail = runBin(repo2, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(testFail.status).toBe(EDIT_EXIT.FAIL_FOCUSED);
    expect(firstLine(testFail.out)).toContain('EDIT_VERDICT: FAIL_FOCUSED reason=test_failed');
    expect(testFail.out).toContain('FIRST_FAILURE: ');
    expect(testFail.out).toContain('REPRO: node --test');
    expect(readVerdict(repo2).ship_gate).toBe(false);
    expect(fs.existsSync(path.join(repo2.work, '.gstack/tmp/pregate.json'))).toBe(false);
  }, 60_000);

  test('exit 2 USAGE_OR_PARSE_ERROR on invalid flags, bad --budget-s, or forbidden --out pregate.json', () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    commit(repo, { 'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n' }, 'edit util');

    const badFlag = runBin(repo, 'gstack-pregate', ['edit-check', '--bogus']);
    expect(badFlag.status).toBe(EDIT_EXIT.USAGE_OR_PARSE_ERROR);
    expect(firstLine(badFlag.out)).toContain('EDIT_VERDICT: USAGE_OR_PARSE_ERROR');

    const badBudget = runBin(repo, 'gstack-pregate', ['edit-check', '--budget-s', '-5']);
    expect(badBudget.status).toBe(EDIT_EXIT.USAGE_OR_PARSE_ERROR);
    expect(firstLine(badBudget.out)).toContain('EDIT_VERDICT: USAGE_OR_PARSE_ERROR');

    const forbiddenOut = runBin(repo, 'gstack-pregate', ['edit-check', '--out', '.gstack/tmp/pregate.json']);
    expect(forbiddenOut.status).toBe(EDIT_EXIT.USAGE_OR_PARSE_ERROR);
    expect(firstLine(forbiddenOut.out)).toContain('EDIT_VERDICT: USAGE_OR_PARSE_ERROR');
    expect(fs.existsSync(path.join(repo.work, '.gstack/tmp/pregate.json'))).toBe(false);
  }, 60_000);

  test('exit 3 UNKNOWN_INCOMPLETE for unmapped_files (even when other mapped tests pass)', () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    commit(repo, {
      'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n',
      'lib/orphan.js': 'exports.lonely = () => 2;\n',
    }, 'touch mapped and unmapped');

    const r = runBin(repo, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(r.status).toBe(EDIT_EXIT.UNKNOWN_INCOMPLETE);
    expect(firstLine(r.out)).toContain('EDIT_VERDICT: UNKNOWN_INCOMPLETE reason=unmapped_files');
    expect(firstLine(r.out)).toContain('unmapped=1');
    const v = readVerdict(repo);
    expect(v.unmapped_files).toEqual(['lib/orphan.js']);
    expect(v.selected_tests).toEqual(['test/util.test.js']);
    expect(v.ship_gate).toBe(false);
    const adm = evaluateEditAdmission(v, {
      currentHeadTree: repo.git('rev-parse', 'HEAD^{tree}'),
      currentWtree: repo.git('rev-parse', 'HEAD^{tree}'),
      targetedRun: { tree_sha: v.tree_sha, passed_files: v.selected_tests, failed: 0 },
    });
    expect(adm).toEqual({ admitted: false, kind: 'UNKNOWN_INCOMPLETE', reason: 'unmapped_files', exit_code: 3 });
  }, 60_000);

  test('exit 3 UNKNOWN_INCOMPLETE for budget_exceeded when tests exceed --budget-s', () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    commit(repo, {
      'test/util.test.js': "const test = require('node:test');\ntest('slow', async () => { await new Promise(r => setTimeout(r, 5000)); });\n",
    }, 'slow test');

    const r = runBin(repo, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main', '--budget-s', '1']);
    expect(r.status).toBe(EDIT_EXIT.UNKNOWN_INCOMPLETE);
    expect(firstLine(r.out)).toContain('EDIT_VERDICT: UNKNOWN_INCOMPLETE reason=budget_exceeded');
    const v = readVerdict(repo);
    expect(v.unmapped).toBe(0);
    expect(v.tests_timed_out).toBeGreaterThanOrEqual(1);
    expect(v.tests_ran).toBe(0);
    expect(v.ship_gate).toBe(false);
  }, 60_000);

  test('exit 3 UNKNOWN_INCOMPLETE for deps_missing when typecheck/tsc returns rc=127', () => {
    const repo = makeFixtureRepo({
      pregate: {
        ...BASE_PREGATE,
        guards: [{ id: 'typecheck', when: ['lib/**/*.js'], command: 'tsc-missing-binary-for-test --noEmit' }],
      },
    });
    repos.push(repo);
    commit(repo, { 'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n' }, 'edit util');

    const r = runBin(repo, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(r.status).toBe(EDIT_EXIT.UNKNOWN_INCOMPLETE);
    expect(firstLine(r.out)).toContain('EDIT_VERDICT: UNKNOWN_INCOMPLETE reason=deps_missing');
    expect(readVerdict(repo).reason).toBe('deps_missing');
    expect(fs.existsSync(path.join(repo.work, '.gstack/tmp/pregate.json'))).toBe(false);

    // Also works when wrapped inside bun run script (exits 127 when tsc is absent)
    const repoBun = makeFixtureRepo({
      pregate: { ...BASE_PREGATE, guards: [{ id: 'typecheck', when: ['lib/**/*.js'], command: 'bun run typecheck' }] },
      baseFiles: { 'package.json': JSON.stringify({ name: 'fx', version: '1.0.0', scripts: { typecheck: 'tsc-missing-binary-for-test --noEmit' } }) + '\n' },
    });
    repos.push(repoBun);
    commit(repoBun, { 'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n' }, 'edit util');
    const rBun = runBin(repoBun, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(rBun.status).toBe(EDIT_EXIT.UNKNOWN_INCOMPLETE);
    expect(firstLine(rBun.out)).toContain('EDIT_VERDICT: UNKNOWN_INCOMPLETE reason=deps_missing');
  }, 60_000);

  test('exit 3 UNKNOWN_INCOMPLETE for zero_tests_on_code_diff and skipped tests (never PASS_FOCUSED)', () => {
    const repo = makeFixtureRepo({
      pregate: { ...BASE_PREGATE, dependencies: { ...BASE_PREGATE.dependencies, 'lib/orphan.js': [] } },
    });
    repos.push(repo);
    commit(repo, { 'lib/orphan.js': 'exports.lonely = () => 3;\n' }, 'code diff with zero tests');
    const r = runBin(repo, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(r.status).toBe(EDIT_EXIT.UNKNOWN_INCOMPLETE);
    expect(firstLine(r.out)).toContain('EDIT_VERDICT: UNKNOWN_INCOMPLETE reason=zero_tests_on_code_diff');

    // All-skipped test file executes 0 tests -> zero_tests_on_code_diff
    const repo2 = makeFixtureRepo();
    repos.push(repo2);
    commit(repo2, { 'test/util.test.js': "const test = require('node:test');\ntest('only skipped', { skip: true }, () => {});\n" }, 'all skipped');
    const r2 = runBin(repo2, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(r2.status).toBe(EDIT_EXIT.UNKNOWN_INCOMPLETE);
    expect(firstLine(r2.out)).toContain('EDIT_VERDICT: UNKNOWN_INCOMPLETE reason=zero_tests_on_code_diff');

    // Partially skipped test file also never returns PASS_FOCUSED
    commit(repo2, { 'test/util.test.js': "const test = require('node:test');\ntest('ok', () => {});\ntest('skipped', { skip: true }, () => {});\n" }, 'partial skip');
    const r3 = runBin(repo2, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(r3.status).toBe(EDIT_EXIT.UNKNOWN_INCOMPLETE);
    expect(readVerdict(repo2).tests_skipped).toBe(1);
  }, 60_000);

  test('exit 4 STALE_TREE on mid-run edit, uncommitted dirty tree, post-check edit, and unreadable base policy', () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    commit(repo, {
      'test/util.test.js': "const fs = require('node:fs');\nconst test = require('node:test');\ntest('mutates tree mid-run', () => { fs.writeFileSync('lib/util.js', 'exports.add = (a, b) => a + b + 99;\\n'); });\n",
    }, 'test mutates tree');
    const mid = runBin(repo, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(mid.status).toBe(EDIT_EXIT.STALE_TREE);
    expect(firstLine(mid.out)).toContain('EDIT_VERDICT: STALE_TREE reason=tree_mutated');

    const repo2 = makeFixtureRepo();
    repos.push(repo2);
    commit(repo2, { 'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n' }, 'clean edit');
    expect(runBin(repo2, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']).status).toBe(EDIT_EXIT.PASS_FOCUSED);

    // Uncommitted post-check edit -> both --verify and direct edit-check refuse with STALE_TREE=4
    write(repo2.work, 'lib/util.js', 'exports.add = (a, b) => a + b + 1;\n');
    const dirtyVerify = runBin(repo2, 'gstack-pregate', ['edit-check', '--verify']);
    expect(dirtyVerify.status).toBe(EDIT_EXIT.STALE_TREE);
    expect(firstLine(dirtyVerify.out)).toContain('EDIT_VERDICT: STALE_TREE reason=tree_mismatch');
    const dirtyRun = runBin(repo2, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(dirtyRun.status).toBe(EDIT_EXIT.STALE_TREE);
    expect(firstLine(dirtyRun.out)).toContain('EDIT_VERDICT: STALE_TREE reason=tree_mismatch');

    // New commit post-check -> previous verdict tree_sha !== HEAD^{tree} -> --verify refuses with STALE_TREE=4
    commit(repo2, { 'lib/util.js': 'exports.add = (a, b) => a + b; // edit 1\n' }, 'commit edit 1');
    expect(runBin(repo2, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']).status).toBe(EDIT_EXIT.PASS_FOCUSED);
    commit(repo2, { 'lib/util.js': 'exports.add = (a, b) => a + b; // edit 2\n' }, 'post-check commit');
    const commitVerify = runBin(repo2, 'gstack-pregate', ['edit-check', '--verify']);
    expect(commitVerify.status).toBe(EDIT_EXIT.STALE_TREE);
    expect(firstLine(commitVerify.out)).toContain('EDIT_VERDICT: STALE_TREE reason=tree_mismatch');

    // Unreadable trusted base policy -> STALE_TREE=4
    const badBase = runBin(repo2, 'gstack-pregate', ['edit-check', '--base', 'nonexistent-base']);
    expect(badBase.status).toBe(EDIT_EXIT.STALE_TREE);
    expect(firstLine(badBase.out)).toContain('EDIT_VERDICT: STALE_TREE reason=policy_unreadable');
  }, 90_000);

  test('escapes and anchors Playwright regex selectors so e2e/a[1].spec.ts never runs a1.spec.ts instead', () => {
    const fakeBin = path.join(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pw-edit-')), 'bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    const argsLog = path.join(fakeBin, 'pw-args.txt');
    const pwScript = path.join(fakeBin, 'playwright');
    fs.writeFileSync(pwScript, [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      `printf '%s\n' "$@" > ${JSON.stringify(argsLog)}`,
      'echo "  ok 1 e2e/a[1].spec.ts:1:1 › bracket test (5ms)"',
      'echo "  1 passed (10ms)"',
    ].join('\n') + '\n', { mode: 0o755 });
    try {
      const repo = makeFixtureRepo({
        pregate: { ...BASE_PREGATE, runner: 'playwright test --reporter=list {files}' },
      });
      repos.push(repo);
      commit(repo, {
        'e2e/a[1].spec.ts': "import { test } from '@playwright/test';\ntest('bracket', () => {});\n",
        'e2e/a1.spec.ts': "import { test } from '@playwright/test';\ntest('plain', () => {});\n",
      }, 'add bracket playwright spec');
      const r = runBin(repo, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main'], {
        PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
      });
      expect(r.status).toBe(EDIT_EXIT.PASS_FOCUSED);
      const args = fs.readFileSync(argsLog, 'utf8').trim().split('\n');
      expect(args).toContain('(?:^|/)e2e/a\\[1\\]\\.spec\\.ts$');
    } finally {
      fs.rmSync(path.dirname(fakeBin), { recursive: true, force: true });
    }
  }, 60_000);

  test('refuses symlink outputs (existing target, dangling target, symlinked parent dir) and protects pregate.json', () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    commit(repo, { 'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n' }, 'clean edit');
    const tmpDir = path.join(repo.work, '.gstack', 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const pregatePath = path.join(tmpDir, 'pregate.json');

    // 1. Existing target symlink: .gstack/tmp/edit-verdict.json -> pregate.json
    const sentinel = '{"schema_version":1,"protected":true}\n';
    fs.writeFileSync(pregatePath, sentinel);
    const defaultOut = path.join(repo.work, EDIT_VERDICT_OUT_REL);
    fs.symlinkSync('pregate.json', defaultOut);
    expect(isForbiddenOutPath(repo.work, defaultOut)).toBe(true);
    const r1 = runBin(repo, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(r1.status).toBe(EDIT_EXIT.USAGE_OR_PARSE_ERROR);
    expect(fs.readFileSync(pregatePath, 'utf8')).toBe(sentinel);
    fs.unlinkSync(defaultOut);

    // 2. Dangling target symlink: custom --out -> non-existent .gstack/tmp/pregate.json
    fs.unlinkSync(pregatePath);
    const customLink = path.join(repo.root, 'dangling-out.json');
    fs.symlinkSync(pregatePath, customLink);
    expect(isForbiddenOutPath(repo.work, customLink)).toBe(true);
    const r2 = runBin(repo, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main', '--out', customLink]);
    expect(r2.status).toBe(EDIT_EXIT.USAGE_OR_PARSE_ERROR);
    expect(fs.existsSync(pregatePath)).toBe(false);

    // 3. Symlinked parent directory -> .gstack/tmp
    const linkDir = path.join(repo.root, 'tmp-dir-link');
    fs.symlinkSync(tmpDir, linkDir, 'dir');
    const viaLinkDir = path.join(linkDir, 'pregate.json');
    expect(isForbiddenOutPath(repo.work, viaLinkDir)).toBe(true);
    const r3 = runBin(repo, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main', '--out', viaLinkDir]);
    expect(r3.status).toBe(EDIT_EXIT.USAGE_OR_PARSE_ERROR);
    expect(fs.existsSync(pregatePath)).toBe(false);
  }, 60_000);

  test('shares wall-clock deadline across regen entries and stops launching once budget expires', () => {
    const sentinel = path.join(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'regen-budget-')), 'second-ran');
    try {
      const repo = makeFixtureRepo({
        registry: {
          $schema: 'https://github.com/garrytan/gstack/docs/pregate.md#generated-v1',
          entries: [
            { id: 'slow-a', command: 'sleep 4', outputs: ['generated/a.md'], inputs: ['src/version.js'] },
            { id: 'slow-b', command: `touch ${JSON.stringify(sentinel)} && sleep 4`, outputs: ['generated/b.md'], inputs: ['src/version.js'] },
          ],
        },
      });
      repos.push(repo);
      commit(repo, { 'src/version.js': "exports.VERSION = '2.0.0';\n" }, 'trigger both slow regens');
      const t0 = Date.now();
      const r = runBin(repo, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main', '--budget-s', '1']);
      const elapsedMs = Date.now() - t0;
      expect(r.status).toBe(EDIT_EXIT.UNKNOWN_INCOMPLETE);
      expect(firstLine(r.out)).toContain('EDIT_VERDICT: UNKNOWN_INCOMPLETE reason=budget_exceeded');
      expect(fs.existsSync(sentinel)).toBe(false);
      // gstack-timing-ok: wall-clock budget bound is the contract under test
      expect(elapsedMs).toBeLessThan(6000);
    } finally {
      fs.rmSync(path.dirname(sentinel), { recursive: true, force: true });
    }
  }, 60_000);

  test('SIGTERM and GSTACK_PARENT_GUARD kill detached test process groups and write no edit-verdict.json', async () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    const pidFile = path.join(repo.root, 'grandchild.pid');
    commit(repo, {
      'test/util.test.js': [
        "const { spawn } = require('node:child_process');",
        "const fs = require('node:fs');",
        "const test = require('node:test');",
        "test('holds open child', async () => {",
        `  const c = spawn('sleep', ['30'], { stdio: 'ignore' });`,
        `  fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));`,
        "  await new Promise(resolve => c.on('exit', resolve));",
        "});",
      ].join('\n') + '\n',
    }, 'add long-running child test');

    const waitForPid = async (file: string): Promise<number> => {
      const end = Date.now() + 15_000;
      while (Date.now() < end) {
        if (fs.existsSync(file)) {
          const n = Number(fs.readFileSync(file, 'utf8').trim());
          if (Number.isInteger(n) && n > 1) return n;
        }
        await new Promise(r => setTimeout(r, 50));
      }
      throw new Error(`timed out waiting for ${file}`);
    };
    const isAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

    // Case 1: SIGTERM kills detached test process group and skips writing edit-verdict.json
    const child1 = spawn(BIN('gstack-pregate'), ['edit-check', '--allow-repo-commands', '--base', 'main'], { cwd: repo.work, env: { ...process.env, ...repo.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let err1 = '';
    child1.stderr.on('data', d => { err1 += String(d); });
    const gpid1 = await waitForPid(pidFile);
    child1.kill('SIGTERM');
    const code1 = await new Promise<number | null>(resolve => child1.on('close', resolve));
    expect(code1).toBe(143);
    expect(err1).toContain('cancelled by SIGTERM');
    expect(err1).toContain('no edit-verdict.json written');
    expect(fs.existsSync(path.join(repo.work, EDIT_VERDICT_OUT_REL))).toBe(false);
    expect(isAlive(gpid1)).toBe(false);

    // Case 2: GSTACK_PARENT_GUARD kills detached test process group when parent stdin closes
    fs.unlinkSync(pidFile);
    const child2 = spawn(BIN('gstack-pregate'), ['edit-check', '--allow-repo-commands', '--base', 'main'], {
      cwd: repo.work,
      env: { ...process.env, ...repo.env, GSTACK_PARENT_GUARD: String(process.pid) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let err2 = '';
    child2.stderr.on('data', d => { err2 += String(d); });
    const gpid2 = await waitForPid(pidFile);
    child2.stdin.end();
    const code2 = await new Promise<number | null>(resolve => child2.on('close', resolve));
    expect(code2).toBe(143);
    expect(err2).toContain('cancelled by parent-exit');
    expect(err2).toContain('no edit-verdict.json written');
    expect(fs.existsSync(path.join(repo.work, EDIT_VERDICT_OUT_REL))).toBe(false);
    expect(isAlive(gpid2)).toBe(false);
  }, 60_000);

  test('trust boundary: refuses executing guards, regen, and tests without --allow-repo-commands (exit 3)', () => {
    const sentinelDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'edit-trust-'));
    const guardHit = path.join(sentinelDir, 'guard-ran');
    const regenHit = path.join(sentinelDir, 'regen-ran');
    const testHit = path.join(sentinelDir, 'test-ran');
    try {
      const repo = makeFixtureRepo({
        pregate: {
          ...BASE_PREGATE,
          guards: [{ id: 'sentinel', when: ['lib/**/*.js'], command: `touch ${JSON.stringify(guardHit)}` }],
        },
        registry: {
          $schema: 'https://github.com/garrytan/gstack/docs/pregate.md#generated-v1',
          entries: [{ id: 'digest', command: `touch ${JSON.stringify(regenHit)} && node gen.js`, outputs: ['generated/**'], inputs: ['src/version.js'] }],
        },
      });
      repos.push(repo);
      commit(repo, {
        'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n',
        'src/version.js': "module.exports = { VERSION: '2.0.0' };\n",
        'test/util.test.js': `const fs = require('node:fs'); const test = require('node:test'); test('s', () => fs.writeFileSync(${JSON.stringify(testHit)}, '1'));\n`,
      }, 'trigger guard, regen, and test');
      const r = runBin(repo, 'gstack-pregate', ['edit-check', '--base', 'main']);
      expect(r.status).toBe(EDIT_EXIT.UNKNOWN_INCOMPLETE);
      expect(firstLine(r.out)).toContain('EDIT_VERDICT: UNKNOWN_INCOMPLETE reason=repo_commands_not_allowed');
      expect(fs.existsSync(guardHit)).toBe(false);
      expect(fs.existsSync(regenHit)).toBe(false);
      expect(fs.existsSync(testHit)).toBe(false);
    } finally {
      fs.rmSync(sentinelDir, { recursive: true, force: true });
    }
  }, 60_000);

  test('verifyEditVerdict enforces --base mismatch and rejects malformed/tampered JSON counts', () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    repo.git('checkout', '-b', 'parent-branch');
    commit(repo, { 'lib/util.js': 'exports.add = (a, b) => a + b + 10;\n' }, 'parent code change');
    repo.git('push', '-q', 'origin', 'parent-branch');
    repo.git('checkout', '-b', 'child-branch');
    commit(repo, { 'docs/notes.md': '# stacked docs edit\n' }, 'docs-only on child');

    const rParent = runBin(repo, 'gstack-pregate', ['edit-check', '--base', 'parent-branch']);
    expect(rParent.status).toBe(EDIT_EXIT.PASS_FOCUSED);
    expect(runBin(repo, 'gstack-pregate', ['edit-check', '--verify', '--base', 'parent-branch']).status).toBe(EDIT_EXIT.PASS_FOCUSED);
    const rWrongBase = runBin(repo, 'gstack-pregate', ['edit-check', '--verify', '--base', 'main']);
    expect(rWrongBase.status).toBe(EDIT_EXIT.STALE_TREE);
    expect(firstLine(rWrongBase.out)).toContain('EDIT_VERDICT: STALE_TREE reason=tree_mismatch');

    const headTree = repo.git('rev-parse', 'HEAD^{tree}');
    const outPath = path.join(repo.work, EDIT_VERDICT_OUT_REL);
    fs.writeFileSync(outPath, JSON.stringify({
      schema_version: 1, state: 'PASS_FOCUSED', exit_code: 0, reason: 'ok', ship_gate: false,
      base: 'origin/main@000000000000', tree_sha: headTree, unmapped: 0, unmapped_files: [],
      selected_tests: ['test/util.test.js'], tests_ran: 1, tests_selected: null,
    }));
    expect(verifyEditVerdict(repo.work, outPath, repo.env, 'main').exit_code).toBe(EDIT_EXIT.STALE_TREE);

    fs.writeFileSync(outPath, JSON.stringify({
      schema_version: 1, state: 'PASS_FOCUSED', exit_code: 0, reason: 'docs_only', ship_gate: false,
      base: 'origin/main@000000000000', tree_sha: headTree, unmapped: 0, unmapped_files: [],
      selected_tests: ['test/util.test.js'], tests_ran: 1, tests_selected: 1, tests_failed: 0,
      tests_skipped: 0, tests_timed_out: 0, guards_passed: 0, guards_total: 0,
    }));
    expect(verifyEditVerdict(repo.work, outPath, repo.env, 'main').exit_code).toBe(EDIT_EXIT.STALE_TREE);
  }, 60_000);

  test('fails closed (UNKNOWN_INCOMPLETE) when remote platform or declared-tier tests remain unrun locally', () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    commit(repo, {
      'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n',
      'test/windows-paths.test.js': "const test = require('node:test');\ntest('windows paths', () => { /* passes on linux; still owed on windows-shard */ });\n",
    }, 'edit both local and remote-only files');
    const rRemote = runBin(repo, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(rRemote.status).toBe(EDIT_EXIT.UNKNOWN_INCOMPLETE);
    expect(firstLine(rRemote.out)).toContain('EDIT_VERDICT: UNKNOWN_INCOMPLETE reason=remote_or_tiered_unrun');

    const repo2 = makeFixtureRepo({
      pregate: { ...BASE_PREGATE, dependencies: { ...BASE_PREGATE.dependencies, 'test/live/**': [] } },
      baseFiles: {
        '.gstack/always-run.json': JSON.stringify({ tests: ['test/util.test.js'] }) + '\n',
        'test/live/feature.test.js': "const test = require('node:test'); test('live', () => {});\n",
      },
    });
    repos.push(repo2);
    commit(repo2, { 'test/live/feature.test.js': "const test = require('node:test'); test('live updated', () => {});\n" }, 'edit declared-tier live test');
    const rTier = runBin(repo2, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(rTier.status).toBe(EDIT_EXIT.UNKNOWN_INCOMPLETE);
    expect(firstLine(rTier.out)).toContain('EDIT_VERDICT: UNKNOWN_INCOMPLETE reason=remote_or_tiered_unrun');
  }, 60_000);

  test('loads user-owned pregate.json guards and fails closed on corrupt user policy', () => {
    const repo = makeFixtureRepo({ pregate: null });
    repos.push(repo);
    const projectsDir = path.join(repo.env.GSTACK_HOME!, 'projects');
    const probe = runBin(repo, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(probe.status).toBe(EDIT_EXIT.PASS_FOCUSED);
    const slug = fs.readdirSync(projectsDir)[0]!;
    const userPolicy = path.join(projectsDir, slug, 'pregate.json');

    fs.writeFileSync(userPolicy, JSON.stringify({
      runner: 'node --test {files}',
      guards: [{ id: 'user-guard', when: ['lib/**/*.js'], command: 'node -e "console.error(\'USER_GUARD_FAIL\'); process.exit(1)"' }],
    }));
    commit(repo, { 'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n' }, 'trigger user-owned guard');
    const rFail = runBin(repo, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(rFail.status).toBe(EDIT_EXIT.FAIL_FOCUSED);
    expect(rFail.out).toContain('FIRST_FAILURE: guard user-guard:');

    fs.writeFileSync(userPolicy, '{not valid json');
    const rBad = runBin(repo, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(rBad.status).toBe(EDIT_EXIT.STALE_TREE);
    expect(firstLine(rBad.out)).toContain('EDIT_VERDICT: STALE_TREE reason=policy_unreadable');
  }, 60_000);

  test('exit-0 guard printing "not on PATH" passes, exit-1 ENOENT fails as guard_failed, and pregate-guards.lab.json is forbidden', () => {
    expect(isForbiddenOutPath('/repo', '/repo/.gstack/tmp/pregate-guards.lab.json')).toBe(true);
    const repoPass = makeFixtureRepo({
      pregate: {
        ...BASE_PREGATE,
        guards: [{ id: 'chatty-ok', when: ['lib/**/*.js'], command: 'node -e "console.log(\'(pass) reports not on PATH\')"' }],
      },
    });
    repos.push(repoPass);
    commit(repoPass, { 'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n' }, 'chatty passing guard');
    const rPass = runBin(repoPass, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(rPass.status).toBe(EDIT_EXIT.PASS_FOCUSED);

    const repoEnoent = makeFixtureRepo({
      pregate: {
        ...BASE_PREGATE,
        guards: [{ id: 'missing-cfg', when: ['lib/**/*.js'], command: 'node -e "console.error(\'ENOENT: No such file or directory: config.json\'); process.exit(1)"' }],
      },
    });
    repos.push(repoEnoent);
    commit(repoEnoent, { 'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n' }, 'failing enoent guard');
    const rFail = runBin(repoEnoent, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(rFail.status).toBe(EDIT_EXIT.FAIL_FOCUSED);
    expect(firstLine(rFail.out)).toContain('EDIT_VERDICT: FAIL_FOCUSED reason=guard_failed');
  }, 60_000);

  test('ignores relative GSTACK_STATE_ROOT user policy while absolute path executes it (positive + negative control)', () => {
    const repo = makeFixtureRepo({ pregate: null });
    repos.push(repo);
    const marker = path.join(repo.root, 'rel-pwn.txt');
    const relRoot = path.join(repo.root, 'rel-state');
    const probe = runBin(repo, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main'], { GSTACK_STATE_ROOT: relRoot });
    expect(probe.status).toBe(EDIT_EXIT.PASS_FOCUSED);
    const slug = fs.readdirSync(path.join(relRoot, 'projects'))[0]!;
    fs.writeFileSync(path.join(relRoot, 'projects', slug, 'pregate.json'), JSON.stringify({
      runner: 'node --test {files}',
      guards: [{ id: 'rel-guard', when: ['lib/**/*.js'], command: `touch ${JSON.stringify(marker)}` }],
    }));
    commit(repo, { 'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n' }, 'trigger relative state root check');
    const rRel = runBin(repo, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main'], { GSTACK_STATE_ROOT: '../rel-state' });
    expect(rRel.status).not.toBe(EDIT_EXIT.FAIL_FOCUSED);
    expect(firstLine(rRel.out)).toContain('guards=0/0');
    expect(fs.existsSync(marker)).toBe(false);
    const rAbs = runBin(repo, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main'], { GSTACK_STATE_ROOT: relRoot });
    expect(rAbs.status).not.toBe(EDIT_EXIT.FAIL_FOCUSED);
    expect(firstLine(rAbs.out)).toContain('guards=1/1');
    expect(fs.existsSync(marker)).toBe(true);
  }, 60_000);

  test('EXPLICIT_COVERAGE_GREEN rejects non-unmapped reasons even when unmapped > 0, and hasUnrunTier precedes unmapped/budget', () => {
    const TREE = 'f'.repeat(40);
    for (const reason of ['repo_commands_not_allowed', 'deps_missing', 'remote_or_tiered_unrun'] as const) {
      const v = makeEditVerdict('UNKNOWN_INCOMPLETE', reason, {
        tree_sha: TREE,
        unmapped: 1,
        unmapped_files: ['lib/orphan.js'],
        selected_tests: ['test/util.test.js'],
      });
      const adm = evaluateEditAdmission(v, {
        currentHeadTree: TREE,
        currentWtree: TREE,
        unmappedCoverage: {
          tree_sha: TREE,
          file_to_tests: { 'lib/orphan.js': ['test/orphan.test.js'] },
          passed_files: ['test/orphan.test.js', 'test/util.test.js'],
          failed: 0,
        },
      });
      expect(adm.admitted).toBe(false);
    }

    const repo = makeFixtureRepo({
      pregate: { ...BASE_PREGATE, dependencies: { ...BASE_PREGATE.dependencies, 'test/live/**': [] } },
      baseFiles: {
        '.gstack/always-run.json': JSON.stringify({ tests: ['test/util.test.js'] }) + '\n',
        'test/live/feature.test.js': "const test = require('node:test'); test('live', () => {});\n",
        'lib/orphan.txt': 'v1\n',
      },
    });
    repos.push(repo);
    commit(repo, {
      'test/live/feature.test.js': "const test = require('node:test'); test('live 2', () => {});\n",
      'lib/orphan.txt': 'v2\n',
    }, 'touch declared-tier test and unmapped file together');
    const r = runBin(repo, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(r.status).toBe(EDIT_EXIT.UNKNOWN_INCOMPLETE);
    expect(firstLine(r.out)).toContain('EDIT_VERDICT: UNKNOWN_INCOMPLETE reason=remote_or_tiered_unrun');
  }, 60_000);

  test('corrupt .gstack/pregate.json or coverage-losing test deletion fails closed, while renamed tests (empty lostCoverage) and valid always-run.json pass', () => {
    const repoPin = makeFixtureRepo();
    repos.push(repoPin);
    commit(repoPin, { '.gstack/pregate.json': '{ BROKEN JSON\n' }, 'corrupt pregate.json');
    const rPin = runBin(repoPin, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(rPin.status).toBe(EDIT_EXIT.UNKNOWN_INCOMPLETE);

    const repoDel = makeFixtureRepo();
    repos.push(repoDel);
    fs.unlinkSync(path.join(repoDel.work, 'test/util.test.js'));
    repoDel.git('add', '-A');
    repoDel.git('commit', '-m', 'delete test file');
    const rDel = runBin(repoDel, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(rDel.status).toBe(EDIT_EXIT.UNKNOWN_INCOMPLETE);

    const repoRename = makeFixtureRepo();
    repos.push(repoRename);
    repoRename.git('mv', 'test/util.test.js', 'test/util-renamed.test.js');
    repoRename.git('commit', '-m', 'rename test file');
    const rRename = runBin(repoRename, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(rRename.status).toBe(EDIT_EXIT.PASS_FOCUSED);
    expect(firstLine(rRename.out)).toContain('EDIT_VERDICT: PASS_FOCUSED reason=ok');
    expect(runBin(repoRename, 'gstack-pregate', ['edit-check', '--verify', '--base', 'main']).status).toBe(EDIT_EXIT.PASS_FOCUSED);

    const repoAlways = makeFixtureRepo({
      baseFiles: { '.gstack/always-run.json': JSON.stringify({ tests: ['test/util.test.js'] }) + '\n' },
    });
    repos.push(repoAlways);
    commit(repoAlways, { '.gstack/always-run.json': JSON.stringify({ tests: ['test/util.test.js'] }, null, 2) + '\n' }, 'reformat always-run.json');
    const rAlways = runBin(repoAlways, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(rAlways.status).toBe(EDIT_EXIT.PASS_FOCUSED);
    expect(firstLine(rAlways.out)).toContain('EDIT_VERDICT: PASS_FOCUSED reason=ok');
    const rAlwaysVerify = runBin(repoAlways, 'gstack-pregate', ['edit-check', '--verify', '--base', 'main']);
    expect(rAlwaysVerify.status).toBe(EDIT_EXIT.PASS_FOCUSED);

    commit(repoAlways, { '.gstack/always-run.json': '{ invalid json\n' }, 'corrupt always-run.json');
    const rMalformed = runBin(repoAlways, 'gstack-pregate', ['edit-check', '--base', 'main', '--json']);
    expect(rMalformed.status).toBe(EDIT_EXIT.STALE_TREE);
    const parsedMalformed = JSON.parse(rMalformed.out);
    expect(parsedMalformed.reason).toBe('policy_unreadable');
    expect(typeof parsedMalformed.first_failure).toBe('string');
    expect(parsedMalformed.first_failure.length).toBeGreaterThan(0);
  }, 60_000);

  test('refuses symlinked .gstack/tmp (direct and via symlinked ancestor alias) and hardlinked pregate.json; blocks manifests under GSTACK_CAPY=1', () => {
    const repoSym = makeFixtureRepo();
    repos.push(repoSym);
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-edit-outside-'));
    const aliasDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-edit-alias-'));
    try {
      fs.rmSync(path.join(repoSym.work, '.gstack/tmp'), { recursive: true, force: true });
      fs.symlinkSync(outsideDir, path.join(repoSym.work, '.gstack/tmp'));
      repoSym.git('add', '.gstack/tmp');
      repoSym.git('commit', '-m', 'commit symlinked .gstack/tmp');
      const rSym = runBin(repoSym, 'gstack-pregate', ['edit-check', '--base', 'main']);
      expect(rSym.status).toBe(EDIT_EXIT.USAGE_OR_PARSE_ERROR);
      expect(fs.existsSync(path.join(outsideDir, 'edit-verdict.json'))).toBe(false);
      const aliasRepo = path.join(aliasDir, 'repo-alias');
      fs.symlinkSync(repoSym.work, aliasRepo);
      const outViaAlias = path.join(aliasRepo, '.gstack', 'tmp', 'edit-verdict.json');
      expect(isForbiddenOutPath(fs.realpathSync.native(repoSym.work), outViaAlias)).toBe(true);
      const rAlias = runBin(repoSym, 'gstack-pregate', ['edit-check', '--base', 'main', '--out', outViaAlias]);
      expect(rAlias.status).toBe(EDIT_EXIT.USAGE_OR_PARSE_ERROR);
      expect(fs.existsSync(path.join(outsideDir, 'edit-verdict.json'))).toBe(false);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
      fs.rmSync(aliasDir, { recursive: true, force: true });
    }

    const repoHard = makeFixtureRepo();
    repos.push(repoHard);
    const tmpDir = path.join(repoHard.work, '.gstack/tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const pregateFile = path.join(tmpDir, 'pregate.json');
    const editFile = path.join(tmpDir, 'edit-verdict.json');
    const sentinel = '{"sentinel":"do-not-overwrite"}\n';
    fs.writeFileSync(pregateFile, sentinel);
    fs.linkSync(pregateFile, editFile);
    commit(repoHard, { 'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n' }, 'hardlink test');
    const rHard = runBin(repoHard, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(rHard.status).toBe(EDIT_EXIT.USAGE_OR_PARSE_ERROR);
    expect(fs.readFileSync(pregateFile, 'utf8')).toBe(sentinel);

    const manifestMarker = path.join(repoHard.root, 'manifest-ran.txt');
    const repoCapy = makeFixtureRepo({
      pregate: {
        ...BASE_PREGATE,
        selection: { 'free-tests.yml/unit': `touch ${JSON.stringify(manifestMarker)} && echo test/util.test.js` },
      },
    });
    repos.push(repoCapy);
    commit(repoCapy, { 'docs/README.md': '# doc update\n' }, 'docs-only under GSTACK_CAPY=1');
    const rDocsCapy = runBin(repoCapy, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main'], { GSTACK_CAPY: '1' });
    expect(rDocsCapy.status).toBe(EDIT_EXIT.PASS_FOCUSED);
    expect(firstLine(rDocsCapy.out)).toContain('EDIT_VERDICT: PASS_FOCUSED reason=docs_only');
    expect(fs.existsSync(manifestMarker)).toBe(false);
    const rDocsNoCapy = runBin(repoCapy, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main']);
    expect(rDocsNoCapy.status).toBe(EDIT_EXIT.PASS_FOCUSED);
    expect(fs.existsSync(manifestMarker)).toBe(true);
    fs.unlinkSync(manifestMarker);
    commit(repoCapy, { 'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n' }, 'code edit under GSTACK_CAPY=1');
    const rCodeCapy = runBin(repoCapy, 'gstack-pregate', ['edit-check', '--allow-repo-commands', '--base', 'main'], { GSTACK_CAPY: '1' });
    expect(rCodeCapy.status).toBe(EDIT_EXIT.UNKNOWN_INCOMPLETE);
    expect(firstLine(rCodeCapy.out)).toContain('EDIT_VERDICT: UNKNOWN_INCOMPLETE reason=deps_missing');
    expect(fs.existsSync(manifestMarker)).toBe(false);
  }, 60_000);
});
