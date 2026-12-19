import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  EDIT_EXIT,
  EDIT_VERDICT_OUT_REL,
  evaluateEditAdmission,
  formatEditVerdictLine,
  isForbiddenOutPath,
  makeEditVerdict,
  type FocusedEditVerdictV1,
} from '../lib/pregate/edit-verdict';
import { BASE_PREGATE, cleanup, commit, makeFixtureRepo, runBin, write, type FixtureRepo } from './helpers/pregate-fixture';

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

    const r = runBin(repo, 'gstack-pregate', ['edit-check', '--base', 'main']);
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

    const guardFail = runBin(repo, 'gstack-pregate', ['edit-check', '--base', 'main']);
    expect(guardFail.status).toBe(EDIT_EXIT.FAIL_FOCUSED);
    expect(firstLine(guardFail.out)).toContain('EDIT_VERDICT: FAIL_FOCUSED reason=guard_failed');
    expect(guardFail.out).toContain('FIRST_FAILURE: guard syntax:');
    expect(guardFail.out).toContain('REPRO: ');
    expect(fs.existsSync(path.join(repo.work, '.gstack/tmp/pregate.json'))).toBe(false);

    // Stale generated file (src/version.js changed without regenerating generated/digest.md)
    const staleDocRepo = makeFixtureRepo();
    repos.push(staleDocRepo);
    commit(staleDocRepo, { 'src/version.js': "module.exports = { VERSION: '2.0.0' };\n" }, 'stale generated doc');
    const regenFail = runBin(staleDocRepo, 'gstack-pregate', ['edit-check', '--base', 'main']);
    expect(regenFail.status).toBe(EDIT_EXIT.FAIL_FOCUSED);
    expect(firstLine(regenFail.out)).toContain('EDIT_VERDICT: FAIL_FOCUSED reason=guard_failed');
    expect(regenFail.out).toContain('FIRST_FAILURE: guard regen:');

    // Failing unit test
    const repo2 = makeFixtureRepo();
    repos.push(repo2);
    commit(repo2, { 'lib/util.js': 'exports.add = (a, b) => a - b;\n' }, 'break util test');
    const testFail = runBin(repo2, 'gstack-pregate', ['edit-check', '--base', 'main']);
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

    const r = runBin(repo, 'gstack-pregate', ['edit-check', '--base', 'main']);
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

    const r = runBin(repo, 'gstack-pregate', ['edit-check', '--base', 'main', '--budget-s', '1']);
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

    const r = runBin(repo, 'gstack-pregate', ['edit-check', '--base', 'main']);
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
    const rBun = runBin(repoBun, 'gstack-pregate', ['edit-check', '--base', 'main']);
    expect(rBun.status).toBe(EDIT_EXIT.UNKNOWN_INCOMPLETE);
    expect(firstLine(rBun.out)).toContain('EDIT_VERDICT: UNKNOWN_INCOMPLETE reason=deps_missing');
  }, 60_000);

  test('exit 3 UNKNOWN_INCOMPLETE for zero_tests_on_code_diff and skipped tests (never PASS_FOCUSED)', () => {
    const repo = makeFixtureRepo({
      pregate: { ...BASE_PREGATE, dependencies: { ...BASE_PREGATE.dependencies, 'lib/orphan.js': [] } },
    });
    repos.push(repo);
    commit(repo, { 'lib/orphan.js': 'exports.lonely = () => 3;\n' }, 'code diff with zero tests');
    const r = runBin(repo, 'gstack-pregate', ['edit-check', '--base', 'main']);
    expect(r.status).toBe(EDIT_EXIT.UNKNOWN_INCOMPLETE);
    expect(firstLine(r.out)).toContain('EDIT_VERDICT: UNKNOWN_INCOMPLETE reason=zero_tests_on_code_diff');

    // All-skipped test file executes 0 tests -> zero_tests_on_code_diff
    const repo2 = makeFixtureRepo();
    repos.push(repo2);
    commit(repo2, { 'test/util.test.js': "const test = require('node:test');\ntest('only skipped', { skip: true }, () => {});\n" }, 'all skipped');
    const r2 = runBin(repo2, 'gstack-pregate', ['edit-check', '--base', 'main']);
    expect(r2.status).toBe(EDIT_EXIT.UNKNOWN_INCOMPLETE);
    expect(firstLine(r2.out)).toContain('EDIT_VERDICT: UNKNOWN_INCOMPLETE reason=zero_tests_on_code_diff');

    // Partially skipped test file also never returns PASS_FOCUSED
    commit(repo2, { 'test/util.test.js': "const test = require('node:test');\ntest('ok', () => {});\ntest('skipped', { skip: true }, () => {});\n" }, 'partial skip');
    const r3 = runBin(repo2, 'gstack-pregate', ['edit-check', '--base', 'main']);
    expect(r3.status).toBe(EDIT_EXIT.UNKNOWN_INCOMPLETE);
    expect(readVerdict(repo2).tests_skipped).toBe(1);
  }, 60_000);

  test('exit 4 STALE_TREE on mid-run edit, uncommitted dirty tree, post-check edit, and unreadable base policy', () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    commit(repo, {
      'test/util.test.js': "const fs = require('node:fs');\nconst test = require('node:test');\ntest('mutates tree mid-run', () => { fs.writeFileSync('lib/util.js', 'exports.add = (a, b) => a + b + 99;\\n'); });\n",
    }, 'test mutates tree');
    const mid = runBin(repo, 'gstack-pregate', ['edit-check', '--base', 'main']);
    expect(mid.status).toBe(EDIT_EXIT.STALE_TREE);
    expect(firstLine(mid.out)).toContain('EDIT_VERDICT: STALE_TREE reason=tree_mutated');

    const repo2 = makeFixtureRepo();
    repos.push(repo2);
    commit(repo2, { 'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n' }, 'clean edit');
    expect(runBin(repo2, 'gstack-pregate', ['edit-check', '--base', 'main']).status).toBe(EDIT_EXIT.PASS_FOCUSED);

    // Uncommitted post-check edit -> both --verify and direct edit-check refuse with STALE_TREE=4
    write(repo2.work, 'lib/util.js', 'exports.add = (a, b) => a + b + 1;\n');
    const dirtyVerify = runBin(repo2, 'gstack-pregate', ['edit-check', '--verify']);
    expect(dirtyVerify.status).toBe(EDIT_EXIT.STALE_TREE);
    expect(firstLine(dirtyVerify.out)).toContain('EDIT_VERDICT: STALE_TREE reason=tree_mismatch');
    const dirtyRun = runBin(repo2, 'gstack-pregate', ['edit-check', '--base', 'main']);
    expect(dirtyRun.status).toBe(EDIT_EXIT.STALE_TREE);
    expect(firstLine(dirtyRun.out)).toContain('EDIT_VERDICT: STALE_TREE reason=tree_mismatch');

    // New commit post-check -> previous verdict tree_sha !== HEAD^{tree} -> --verify refuses with STALE_TREE=4
    commit(repo2, { 'lib/util.js': 'exports.add = (a, b) => a + b; // edit 1\n' }, 'commit edit 1');
    expect(runBin(repo2, 'gstack-pregate', ['edit-check', '--base', 'main']).status).toBe(EDIT_EXIT.PASS_FOCUSED);
    commit(repo2, { 'lib/util.js': 'exports.add = (a, b) => a + b; // edit 2\n' }, 'post-check commit');
    const commitVerify = runBin(repo2, 'gstack-pregate', ['edit-check', '--verify']);
    expect(commitVerify.status).toBe(EDIT_EXIT.STALE_TREE);
    expect(firstLine(commitVerify.out)).toContain('EDIT_VERDICT: STALE_TREE reason=tree_mismatch');

    // Unreadable trusted base policy -> STALE_TREE=4
    const badBase = runBin(repo2, 'gstack-pregate', ['edit-check', '--base', 'nonexistent-base']);
    expect(badBase.status).toBe(EDIT_EXIT.STALE_TREE);
    expect(firstLine(badBase.out)).toContain('EDIT_VERDICT: STALE_TREE reason=policy_unreadable');
  }, 90_000);
});
