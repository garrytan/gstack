/**
 * GST-2500: a `[]` declaration on a folder inside a test directory
 * (`tests/live/**`, never the whole `test/**`) keeps the selected tests under it
 * out of the local lane, and pregate says so. alphaclaw's tests/live/** and
 * tests/container/** need their own tier; before this the lane ran them and the
 * repo's runner found no test files. Fixture code only, never alphaclaw's.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { testVerdict } from '../lib/checks';
import { lanesCheck } from '../lib/pregate/checks/lanes';
import { buildContext } from '../lib/pregate/context';
import type { ApiRun, RunProfile, RunSource } from '../lib/run-evidence';
import { BASE_PREGATE, cleanup, commit, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/pregate-fixture';

const TIER_TEST = "const test = require('node:test');\nconst { v } = require('./fixture');\ntest('needs the live tier', () => { throw new Error('tier test ran in the local lane ' + v); });\n";
const OUTSIDE_TEST = "const test = require('node:test');\nconst { v } = require('../tests/live/fixture');\ntest('reads the live fixture', () => { if (v !== 1) throw new Error('bad'); });\n";
const SCRIPT_TEST = "const test = require('node:test');\ntest('a test under a non-test glob', () => { throw new Error('script test ran'); });\n";
const BASE_FILES = { 'tests/live/fixture.js': 'exports.v = 1;\n', 'tests/live/x.test.js': TIER_TEST, 'test/outside.test.js': OUTSIDE_TEST, 'scripts/z.test.js': SCRIPT_TEST };

const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });
const fixture = (declared: Record<string, string[]>) => {
  const repo = makeFixtureRepo({ pregate: { ...BASE_PREGATE, dependencies: { ...BASE_PREGATE.dependencies, ...declared } }, baseFiles: BASE_FILES });
  repos.push(repo);
  return repo;
};
const lanes = (repo: FixtureRepo) => runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', '--only', 'lanes', '--explain']);
const LINE = /lanes: declared test tree tests\/live\/\*\*: 1 test file\(s\) not run in the local lane \(declared \[\] in origin\/main@[0-9a-f]{12}:\.gstack\/pregate\.json; the repo runs them in their own tier\)/;

describe('declared test trees', () => {
  test('a touched test under a [] test-tree glob is not run and the drop is printed and recorded', () => {
    const repo = fixture({ 'tests/live/**': [] });
    commit(repo, { 'tests/live/x.test.js': TIER_TEST + '\n' });
    const r = lanes(repo);
    expect(r.out).not.toContain('tier test ran in the local lane');
    expect(r.status).toBe(EXIT.ok);
    expect(r.out).toMatch(LINE);
    const recorded = JSON.parse(fs.readFileSync(path.join(repo.work, '.gstack', 'tmp', 'pregate.json'), 'utf8')).checks.find((c: { id: string }) => c.id === 'lanes');
    expect(recorded.lines.map((l: string) => `lanes: ${l}`).join('\n')).toMatch(LINE);
    expect(r.out).toContain('tests/live/x.test.js: not run in the local lane; tests/live/** is declared [] in .gstack/pregate.json (its own tier)');
    expect(r.out).toContain('no local lane; 0 requires-remote obligation(s); 1 test file(s) in declared test trees not run here');
    expect(r.out).not.toContain('has no test lane');
  });

  test('a test outside the glob that imports a file inside it still runs; the tier test it shares the file with does not', () => {
    const repo = fixture({ 'tests/live/**': [] });
    commit(repo, { 'tests/live/fixture.js': 'exports.v = 1; \n' });
    const r = lanes(repo);
    expect(r.status).toBe(EXIT.ok);
    expect(r.out).toContain('test/outside.test.js ← tests/live/fixture.js');
    expect(r.out).toMatch(LINE);
    expect(r.out).toContain("ran: node --test 'test/outside.test.js'");
    expect(r.out).not.toContain('tier test ran in the local lane');
  });

  test('with no declaration, a glob that does not match, or a [] on the whole test directory, the tier test is still selected and run', () => {
    for (const declared of [{}, { 'tests/container/**': [] }, { 'tests/**': [] }, { 'tests/live/x.test.js': [] }] as Array<Record<string, string[]>>) {
      const repo = fixture(declared);
      commit(repo, { 'tests/live/x.test.js': TIER_TEST + '\n' });
      const r = lanes(repo);
      expect(r.status).not.toBe(EXIT.ok);
      expect(r.out).toContain('tests/live/x.test.js (itself a test)');
      expect(r.out).not.toContain('declared test tree');
    }
  });

  test('touching only a declared-tier test still runs the always_run tests', () => {
    const repo = makeFixtureRepo({ pregate: { ...BASE_PREGATE, dependencies: { ...BASE_PREGATE.dependencies, 'tests/live/**': [] } }, baseFiles: { ...BASE_FILES, 'test/tree-tripwire.test.js': "const test = require('node:test');\ntest('scans the tree', () => {});\n", '.gstack/always-run.json': JSON.stringify({ tests: ['test/*-tripwire.test.js'] }) } });
    repos.push(repo);
    commit(repo, { 'tests/live/x.test.js': TIER_TEST + '\n' });
    const r = lanes(repo);
    expect(r.status).toBe(EXIT.ok);
    expect(r.out).toContain('test/tree-tripwire.test.js (always_run, .gstack/always-run.json)');
    expect(r.out).toContain("ran: node --test 'test/tree-tripwire.test.js'");
    expect(r.out).toMatch(LINE);
    expect(r.out).not.toContain('tier test ran in the local lane');
  });

  test('a [] for a test folder added only on the branch is refused under --policy-from head', () => {
    const repo = fixture({});
    commit(repo, { '.gstack/pregate.json': JSON.stringify({ ...BASE_PREGATE, dependencies: { ...BASE_PREGATE.dependencies, 'tests/live/**': [] } }) + '\n', 'tests/live/x.test.js': TIER_TEST + '\n' });
    const r = runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', '--only', 'lanes', '--policy-from', 'head']);
    expect(r.status).toBe(EXIT.refused);
    expect(r.err).toContain('(PREGATE_HEAD_POLICY_LOOSENS');
  });

  test('an always_run test inside the declared tree still runs, whether always_run added it or the diff selected it first', () => {
    for (const touched of <Array<Record<string, string>>>[{ 'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n' }, { 'tests/live/x.test.js': TIER_TEST + '\n' }]) {
      const repo = makeFixtureRepo({ pregate: { ...BASE_PREGATE, dependencies: { ...BASE_PREGATE.dependencies, 'tests/live/**': [] } }, baseFiles: { ...BASE_FILES, '.gstack/always-run.json': JSON.stringify({ tests: ['tests/live/**'] }) } });
      repos.push(repo);
      commit(repo, touched);
      const r = lanes(repo);
      expect(r.status).not.toBe(EXIT.ok);
      expect(r.out).toContain('tier test ran in the local lane');
      expect(r.out).not.toContain('declared test tree');
    }
  });

  test('with no base or user policy, a [] the branch adds in its bootstrap policy drops nothing under --policy-from head', () => {
    const repo = makeFixtureRepo({ pregate: null, baseFiles: BASE_FILES });
    repos.push(repo);
    commit(repo, { '.gstack/pregate.json': JSON.stringify({ ...BASE_PREGATE, dependencies: { ...BASE_PREGATE.dependencies, 'tests/live/**': [] } }) + '\n', 'tests/live/x.test.js': TIER_TEST + '\n' });
    const r = runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', '--only', 'lanes', '--policy-from', 'head']);
    expect(r.status).not.toBe(EXIT.ok);
    expect(r.out).toContain('tier test ran in the local lane');
    expect(r.out).not.toContain('declared test tree');
  });

  test('on a small machine the remote gate still owes a declared-tree test: the exclusion is local-only', async () => {
    const repo = makeFixtureRepo({ pregate: { ...BASE_PREGATE, remote_gate: 'node scripts/remote-gate.js', dependencies: { ...BASE_PREGATE.dependencies, 'tests/live/**': [] } }, baseFiles: BASE_FILES });
    repos.push(repo);
    commit(repo, { 'tests/live/x.test.js': TIER_TEST + '\n' });
    const loaded = buildContext({ repoRoot: repo.work, base: 'main', policyFrom: 'base', allowRepoCommands: true, env: { ...process.env, ...repo.env }, progress: () => {}, cores: 4, testBackend: 'local' });
    if (!('ctx' in loaded)) throw new Error('fixture context refused');
    const r = await lanesCheck.run(loaded.ctx);
    expect(r.status).toBe('requires-remote');
    expect(r.remote?.find(o => o.lane === 'pregate.json/remote_gate')?.tests).toEqual(['tests/live/x.test.js']);
  });

  test('a [] declaration on a glob that names no test directory keeps running the tests under it', () => {
    const repo = fixture({ 'scripts/**': [] });
    commit(repo, { 'scripts/z.test.js': SCRIPT_TEST + '\n' });
    const r = lanes(repo);
    expect(r.status).not.toBe(EXIT.ok);
    expect(r.out).toContain('scripts/z.test.js (itself a test)');
    expect(r.out).not.toContain('declared test tree');
  });

  // Value: protects=gstack-checks quick/run/status never report PASS or not_covered=none on a tests/live/**-only diff,
  //   preserve not_covered=tests/live/** on mixed local+deferred diffs and across --from-run reuse filtering, and keep
  //   clean PASS on an empty diff control; fails_when=deferred tiers vanish into PASS/not_covered=none or status deadlocks;
  //   seam=real bin/gstack-checks quick/run/status and lanesCheck with fromRun
  test('gstack-checks quick, run, and status disclose DEFERRED and not_covered for tests/live/**-only, mixed+reuse, and empty diff control', async () => {
    const liveWorkflow = 'name: Live Tests\non: [workflow_dispatch]\njobs:\n  live:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: node --test tests/live/*.test.js\n';
    const makeChecksRepo = () => {
      const repo = makeFixtureRepo({
        pregate: { ...BASE_PREGATE, dependencies: { ...BASE_PREGATE.dependencies, 'tests/live/**': [], 'package.json': [], 'scripts/**': [] } },
        baseFiles: {
          ...BASE_FILES,
          'package.json': JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: 'node --test test/*.test.js', typecheck: 'node -e "process.exit(0)"' } }, null, 2) + '\n',
          '.github/workflows/live-tests.yml': liveWorkflow,
        },
      });
      repos.push(repo);
      expect(runBin(repo, 'gstack-checks', ['trust', '--base', 'main']).status).toBe(0);
      return repo;
    };

    // 1. tests/live/**-only diff: failing live test does NOT run; quick/run/status disclose DEFERRED + not_covered=tests/live/** + CI lane (never PASS).
    const deferredRepo = makeChecksRepo();
    commit(deferredRepo, { 'tests/live/x.test.js': TIER_TEST + '// touched\n' });
    const qDef = runBin(deferredRepo, 'gstack-checks', ['quick', '--base', 'main']);
    expect(qDef.status).toBe(0);
    expect(qDef.out).not.toContain('VERIFY PASS: tests');
    expect(qDef.out).toContain('tests DEFERRED');
    expect(qDef.out).toContain('not run here');
    expect(qDef.out).toContain('tests/live/**');
    const rDef = runBin(deferredRepo, 'gstack-checks', ['run', '--base', 'main']);
    expect(rDef.status).toBe(0);
    expect(rDef.out).toContain('CHECK typecheck PASS');
    expect(rDef.out).toContain('CHECK tests DEFERRED');
    expect(rDef.out).not.toContain('CHECK tests PASS');
    expect(rDef.out).toContain('not run here');
    expect(rDef.out).toContain('NOT_COVERED tests/live/**');
    const stDef = runBin(deferredRepo, 'gstack-checks', ['status', '--base', 'main']);
    expect(stDef.status).toBe(0);
    expect(stDef.out).toStartWith('READY_FOR_SHIP');
    expect(stDef.out).toContain('tests=DEFERRED');
    expect(stDef.out).toContain('not_covered=tests/live/**');
    expect(stDef.out).toContain('not run here');
    expect(stDef.out).toContain('live-tests.yml/live');

    // Unrelated prefix-sharing workflow (tests/live-legacy/) must NOT be named as clearing tests/live/**.
    const legacyWf = 'name: Legacy\non: [workflow_dispatch]\njobs:\n  legacy:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: node --test tests/live-legacy/*.test.js\n';
    const legacyRepo = makeFixtureRepo({
      pregate: { ...BASE_PREGATE, dependencies: { ...BASE_PREGATE.dependencies, 'tests/live/**': [] } },
      baseFiles: { ...BASE_FILES, '.github/workflows/legacy.yml': legacyWf },
    });
    repos.push(legacyRepo);
    expect(runBin(legacyRepo, 'gstack-checks', ['trust', '--base', 'main']).status).toBe(0);
    commit(legacyRepo, { 'tests/live/x.test.js': TIER_TEST + '// legacy boundary\n' });
    expect(runBin(legacyRepo, 'gstack-checks', ['run', '--base', 'main']).status).toBe(0);
    const stLeg = runBin(legacyRepo, 'gstack-checks', ['status', '--base', 'main']);
    expect(stLeg.status).toBe(0);
    expect(stLeg.out).not.toContain('legacy.yml/legacy');
    expect(stLeg.out).toContain('tests/live/** CI tier');

    // 2. Tests-only repo (no typecheck) with tests/live/**-only diff: quick skips (never VERIFY PASS), status does not deadlock.
    const testsOnly = fixture({ 'tests/live/**': [] });
    commit(testsOnly, { 'tests/live/x.test.js': TIER_TEST + '// tests-only\n' });
    expect(runBin(testsOnly, 'gstack-checks', ['trust', '--base', 'main']).status).toBe(0);
    const qOnly = runBin(testsOnly, 'gstack-checks', ['quick', '--base', 'main']);
    expect(qOnly.status).toBe(0);
    expect(qOnly.out).toStartWith('VERIFY skipped:');
    expect(qOnly.out).not.toContain('VERIFY PASS');
    expect(qOnly.out).toContain('tests DEFERRED (not run here: tests/live/**)');
    const rOnly = runBin(testsOnly, 'gstack-checks', ['run', '--base', 'main']);
    expect(rOnly.status).toBe(0);
    expect(rOnly.out).toContain('CHECK tests DEFERRED');
    expect(rOnly.out).not.toContain('CHECK tests PASS');
    const stOnly = runBin(testsOnly, 'gstack-checks', ['status', '--base', 'main']);
    expect(stOnly.status).toBe(0);
    expect(stOnly.out).toContain('tests=DEFERRED');
    expect(stOnly.out).toContain('not_covered=tests/live/**');

    // 3. Mixed local + deferred (tests/live/fixture.js -> test/outside.test.js + tests/live/x.test.js):
    //    local passes AND not_covered preserves tests/live/** on quick, run, status, AND after --from-run reuse filtering.
    const mixedRepo = makeChecksRepo();
    const mixedHead = commit(mixedRepo, { 'tests/live/fixture.js': 'exports.v = 1; // mixed\n' });
    const qMix = runBin(mixedRepo, 'gstack-checks', ['quick', '--base', 'main']);
    expect(qMix.status).toBe(0);
    expect(qMix.out).toContain('VERIFY PASS: typecheck, tests');
    expect(qMix.out).toContain('not run here: tests/live/**');
    const rMix = runBin(mixedRepo, 'gstack-checks', ['run', '--base', 'main']);
    expect(rMix.status).toBe(0);
    expect(rMix.out).toContain('CHECK tests PASS');
    expect(rMix.out).toContain('NOT_COVERED tests/live/**');
    const stMix = runBin(mixedRepo, 'gstack-checks', ['status', '--base', 'main']);
    expect(stMix.status).toBe(0);
    expect(stMix.out).toContain('checks=typecheck,tests');
    expect(stMix.out).toContain('not_covered=tests/live/**');

    // Reuse filtering (--from-run covers test/outside.test.js): deferred tiers attached before filtering still survive.
    const loaded = buildContext({ repoRoot: mixedRepo.work, base: 'main', policyFrom: 'base', allowRepoCommands: true, env: { ...process.env, ...mixedRepo.env }, progress: () => {}, cores: 16, testBackend: 'local' });
    if (!('ctx' in loaded)) throw new Error('fixture context refused');
    const localOs = process.platform === 'darwin' ? 'macOS' : 'Linux';
    const profile: RunProfile = { workflow: 'free-tests.yml', events: ['pull_request', 'workflow_dispatch'], jobs: ['unit'], artifact: 'tested-tree', os: localOs };
    const api: ApiRun = { id: 100, run_attempt: 1, status: 'completed', conclusion: 'success', event: 'workflow_dispatch', head_sha: mixedHead, path: '.github/workflows/free-tests.yml', created_at: '2026-10-30T10:00:00Z', updated_at: '2026-10-30T10:30:00Z', repository: { full_name: 'fx/fx' }, head_repository: { full_name: 'fx/fx' } };
    const runSrc: RunSource = {
      repo: 'fx/fx',
      profiles: { 'ci-reuse/free-tests': profile },
      now: new Date('2026-10-30T12:00:00Z'),
      deps: {
        run: () => api,
        runsForHead: () => [api],
        jobs: () => [{ name: 'unit', conclusion: 'success' }],
        artifact: () => ({ run_id: 100, run_attempt: 1, event: 'workflow_dispatch', sha: mixedHead, head_sha: mixedHead, tree: mixedRepo.git('rev-parse', `${mixedHead}^{tree}`), os: [localOs], files: ['test/outside.test.js'], tests: 1 }),
        commitTree: sha => mixedRepo.git('rev-parse', `${sha}^{tree}`),
      },
    };
    loaded.ctx.fromRun = { ref: '100', check: runSrc };
    const reusedLane = await lanesCheck.run(loaded.ctx);
    expect(reusedLane.status).toBe('pass');
    expect(reusedLane.from_run?.files).toEqual(['test/outside.test.js']);
    expect(reusedLane.deferred).toEqual(['tests/live/**']);
    expect(reusedLane.deferredOnly).toBeUndefined();
    const reusedVerdict = testVerdict(reusedLane);
    expect([reusedVerdict.verdict, reusedVerdict.notCovered]).toEqual(['PASS', ['tests/live/**']]);

    // 4. Empty diff control: no touched files -> clean PASS with not_covered=none (never DEFERRED).
    const emptyRepo = makeChecksRepo();
    const qEmpty = runBin(emptyRepo, 'gstack-checks', ['quick', '--base', 'main']);
    expect(qEmpty.status).toBe(0);
    expect(qEmpty.out).toMatch(/VERIFY PASS: typecheck, tests in [\d.]+s\n$/);
    const rEmpty = runBin(emptyRepo, 'gstack-checks', ['run', '--base', 'main']);
    expect(rEmpty.status).toBe(0);
    expect(rEmpty.out).toContain('CHECK tests PASS');
    expect(rEmpty.out).not.toContain('DEFERRED');
    expect(rEmpty.out).not.toContain('NOT_COVERED');
    const stEmpty = runBin(emptyRepo, 'gstack-checks', ['status', '--base', 'main']);
    expect(stEmpty.status).toBe(0);
    expect(stEmpty.out).toMatch(/^READY_FOR_SHIP tree=\w+ checks=typecheck,tests not_covered=none\n$/);
  }, 120_000);
});
