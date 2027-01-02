/**
 * gstack-checks offline and no-remote local-manifest fallback:
 * verifies manifest detection across package.json, pyproject.toml, go.mod,
 * Makefile, and Cargo.toml without inventing commands, end-to-end detect/trust/
 * run/quick/status under local-fallback, unchanged base-policy behavior when
 * origin/<base> exists, and fail-closed gstack-pregate on missing remote base.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { detectLocalTestRunner, load, makefileTargets, manifestChecks, status } from '../lib/checks';
import { runScriptSync } from '../lib/script-invocation';
import { BASE_PREGATE, BIN, cleanup, commit, makeFixtureRepo, runBin, write, type FixtureRepo } from './helpers/pregate-fixture';

const repos: FixtureRepo[] = [];
const dirs: string[] = [];
/** One build cache for the file: with an empty one per test, each Go test compiled Go's standard library again. */
const goCache = fs.mkdtempSync(path.join(os.tmpdir(), 'checks-offline-gocache-'));
afterAll(() => fs.rmSync(goCache, { recursive: true, force: true }));
afterEach(() => {
  while (repos.length) cleanup(repos.pop()!);
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

interface LocalRepo {
  root: string;
  work: string;
  home: string;
  env: Record<string, string>;
  git: (...args: string[]) => string;
  checks: (args: string[], extraEnv?: Record<string, string>) => { status: number | null; out: string; err: string };
  pregate: (args: string[], extraEnv?: Record<string, string>) => { status: number | null; out: string; err: string };
}

function makeLocalRepo(files: Record<string, string>, opts: { branch?: string; remoteUrl?: string } = {}): LocalRepo {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-checks-local-'));
  dirs.push(root);
  const work = path.join(root, 'work');
  const home = path.join(root, 'home');
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const gitconfig = path.join(root, 'gitconfig');
  fs.writeFileSync(gitconfig, '[user]\n\tname = Test User\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n');
  const env: Record<string, string> = {
    GSTACK_STATE_ROOT: home,
    GSTACK_HOME: home,
    GSTACK_STATE_DIR: home,
    HOME: home,
    GOCACHE: goCache,
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const gitEnv = { ...process.env, ...env };
  const git = (...args: string[]): string => {
    const r = spawnSync('git', args, { cwd: work, env: gitEnv, encoding: 'utf8', timeout: 30_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return (r.stdout ?? '').trim();
  };
  git('init', '-q', '-b', opts.branch ?? 'main');
  if (opts.remoteUrl) git('remote', 'add', 'origin', opts.remoteUrl);
  for (const [rel, body] of Object.entries(files)) write(work, rel, body);
  git('add', '-A');
  git('commit', '-qm', 'init');
  const runTool = (bin: string, args: string[], extraEnv: Record<string, string> = {}) => {
    const cleanEnv: Record<string, string | undefined> = { ...process.env };
    for (const k of Object.keys(cleanEnv)) if (k.startsWith('GSTACK_')) delete cleanEnv[k];
    const r = runScriptSync(BIN(bin), args, {
      cwd: work,
      encoding: 'utf8',
      timeout: 120_000,
      env: { ...cleanEnv, ...env, ...extraEnv },
    });
    return { status: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
  };
  return {
    root,
    work,
    home,
    env,
    git,
    checks: (args, extraEnv) => runTool('gstack-checks', args, extraEnv),
    pregate: (args, extraEnv) => runTool('gstack-pregate', args, extraEnv),
  };
}

describe('local manifest parsing (Makefile and test runner detection)', () => {
  // Value: protects=Makefile rule parsing detects real targets without inventing commands from variables, .PHONY, define blocks, or comments;
  //   fails_when=variable assignments (:=, ::=, =), target-specific variables, .PHONY, or define blocks trigger false checks;
  //   seam=makefileTargets and manifestChecks; no_claim=GNU Make dynamic $(eval) targets
  test('makefileTargets parses declared rules and ignores assignments, .PHONY, comments, and define blocks', () => {
    const text = [
      '# lint: comment should be ignored',
      '.PHONY: lint test build typecheck check',
      'lint := ruff',
      'build ::= cargo',
      'typecheck = mypy',
      'check: CFLAGS = -O2',
      'define HELPER',
      'build:',
      '\techo inside define',
      'endef',
      'all:',
      '\ttrue',
      'lint: fmt # inline comment with = sign',
      '\truff check .',
      'test:: deps',
      '\tpytest',
    ].join('\n') + '\n';
    const targets = makefileTargets(text);
    expect([...targets].sort()).toEqual(['all', 'lint', 'test']);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-checks-mk-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'Makefile'), text);
    expect(manifestChecks(dir)).toEqual([{ name: 'lint', command: 'make -f Makefile lint', source: 'Makefile' }]);
    expect(detectLocalTestRunner(dir)).toEqual({ command: 'make -f Makefile test', source: 'Makefile', kind: 'manifest-script' });

    // A Makefile with check: but no test: uses make -f Makefile check as its test runner without duplicating in manifestChecks.
    fs.writeFileSync(path.join(dir, 'Makefile'), 'lint:\n\ttrue\ncheck:\n\ttrue\n');
    expect(manifestChecks(dir)).toEqual([{ name: 'lint', command: 'make -f Makefile lint', source: 'Makefile' }]);
    expect(detectLocalTestRunner(dir)).toEqual({ command: 'make -f Makefile check', source: 'Makefile', kind: 'manifest-script' });

    // Negative control: Makefile with only non-check targets declares nothing.
    fs.writeFileSync(path.join(dir, 'Makefile'), 'all:\n\ttrue\nclean:\n\trm -rf dist\n');
    expect(manifestChecks(dir)).toEqual([]);
    expect(detectLocalTestRunner(dir)).toBeNull();
  });

  // Value: protects=detectLocalTestRunner detects declared runners across all 5 manifests and never invents one when absent;
  //   fails_when=npm default "no test specified" stub or bare pyproject.toml produces a fake runner;
  //   seam=detectLocalTestRunner and manifestChecks; no_claim=custom non-standard build tools
  test('detectLocalTestRunner covers all 5 manifests without inventing undeclared commands', () => {
    const mk = (files: Record<string, string>) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-checks-runner-'));
      dirs.push(dir);
      for (const [rel, body] of Object.entries(files)) write(dir, rel, body);
      return dir;
    };

    // package.json stub declares nothing
    const stubPkg = mk({ 'package.json': JSON.stringify({ name: 'x', scripts: { test: 'echo "Error: no test specified" && exit 1' } }) });
    expect(detectLocalTestRunner(stubPkg)).toBeNull();
    expect(manifestChecks(stubPkg)).toEqual([]);

    // package.json with bun.lock
    const bunPkg = mk({ 'bun.lock': '', 'package.json': JSON.stringify({ name: 'x', scripts: { test: 'bun test' } }) });
    expect(detectLocalTestRunner(bunPkg)).toEqual({ command: 'bun run test', source: 'package.json', body: 'bun test', kind: 'manifest-script' });

    // pyproject.toml without pytest/ruff/mypy declares nothing
    const barePy = mk({ 'pyproject.toml': '[project]\nname = "demo"\n' });
    expect(detectLocalTestRunner(barePy)).toBeNull();
    expect(manifestChecks(barePy)).toEqual([]);

    // pyproject.toml with pytest, ruff, mypy
    const fullPy = mk({ 'pyproject.toml': '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n[tool.ruff]\n[tool.mypy]\n' });
    expect(detectLocalTestRunner(fullPy)).toEqual({ command: 'python3 -m pytest', source: 'pyproject.toml', kind: 'ecosystem-default' });
    expect(manifestChecks(fullPy).map(c => c.command)).toEqual(['ruff check .', 'mypy .']);

    // go.mod
    const goDir = mk({ 'go.mod': 'module example.com/demo\n\ngo 1.22\n' });
    expect(detectLocalTestRunner(goDir)).toEqual({ command: 'go test ./...', source: 'go.mod', kind: 'ecosystem-default' });
    expect(manifestChecks(goDir).map(c => c.name)).toEqual(['vet', 'build']);

    // Cargo.toml
    const cargoDir = mk({ 'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\n' });
    expect(detectLocalTestRunner(cargoDir)).toEqual({ command: 'cargo test', source: 'Cargo.toml', kind: 'ecosystem-default' });
    expect(manifestChecks(cargoDir).map(c => c.command)).toEqual(['cargo check --all-targets']);

    // CLAUDE.md Health Stack test row takes precedence over manifest defaults
    const stackDir = mk({
      'CLAUDE.md': '## Health Stack\n- lint: ruff check .\n- test: pytest -q\n',
      'pyproject.toml': '[tool.pytest.ini_options]\n',
    });
    expect(detectLocalTestRunner(stackDir)).toEqual({ command: 'pytest -q', source: 'CLAUDE.md Health Stack', kind: 'manifest-script' });
  });
});

describe('gstack-checks offline and no-remote local-fallback CLI', () => {
  // Value: protects=detect exits 0 across all 5 manifests (plus empty repo) under both GSTACK_OFFLINE=1 (unfetched origin) and no-remote local repos;
  //   fails_when=any manifest repo hits exit 3 POLICY_SOURCE_UNAVAILABLE or omits policy local-fallback;
  //   seam=real bin/gstack-checks detect; no_claim=running language toolchains not installed on the host
  test('detect exits 0 with local-fallback across package.json, pyproject.toml, go.mod, Makefile, Cargo.toml, and empty repo', () => {
    const cases: Array<{
      name: string;
      files: Record<string, string>;
      expectOut: string[];
    }> = [
      {
        name: 'package.json',
        files: {
          'package.json': JSON.stringify({ name: 'demo', scripts: { typecheck: 'tsc --noEmit', lint: 'eslint .', test: 'node --test' } }, null, 2) + '\n',
        },
        expectOut: [
          'CHECK typecheck npm run typecheck (runs: tsc --noEmit)  (package.json)',
          'CHECK lint npm run lint (runs: eslint .)  (package.json)',
          'TESTS local fallback against HEAD (policy local-fallback; runner npm run test (runs: node --test)  (package.json))',
          'TRUST untrusted',
        ],
      },
      {
        name: 'pyproject.toml',
        files: {
          'pyproject.toml': '[project]\nname = "demo"\n[tool.ruff]\n[tool.mypy]\n[tool.pytest.ini_options]\n',
        },
        expectOut: [
          'CHECK lint ruff check .  (pyproject.toml)',
          'CHECK typecheck mypy .  (pyproject.toml)',
          'TESTS local fallback against HEAD (policy local-fallback; runner python3 -m pytest  (pyproject.toml))',
          'TRUST untrusted',
        ],
      },
      {
        name: 'go.mod',
        files: {
          'go.mod': 'module example.com/demo\n\ngo 1.22\n',
        },
        expectOut: [
          'CHECK vet go vet ./...  (go.mod)',
          'CHECK build go build -o ',
          'TESTS local fallback against HEAD (policy local-fallback; runner go test ./...  (go.mod))',
          'TRUST untrusted',
        ],
      },
      {
        name: 'Makefile',
        files: {
          Makefile: 'lint:\n\techo linting\nbuild:\n\techo building\ntest:\n\techo testing\n',
        },
        expectOut: [
          'CHECK lint make -f Makefile lint  (Makefile)',
          'CHECK build make -f Makefile build  (Makefile)',
          'TESTS local fallback against HEAD (policy local-fallback; runner make -f Makefile test  (Makefile))',
          'TRUST untrusted',
        ],
      },
      {
        name: 'Cargo.toml',
        files: {
          'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\n[lints.clippy]\nall = "warn"\n',
        },
        expectOut: [
          'CHECK build cargo check --all-targets  (Cargo.toml)',
          'CHECK lint cargo clippy --all-targets  (Cargo.toml)',
          'TESTS local fallback against HEAD (policy local-fallback; runner cargo test  (Cargo.toml))',
          'TRUST untrusted',
        ],
      },
      {
        name: 'empty repo',
        files: { 'README.md': '# empty\n' },
        expectOut: ['CHECKS: none'],
      },
    ];

    for (const c of cases) {
      // No-remote local git repo
      const local = makeLocalRepo(c.files);
      const detLocal = local.checks(['detect']);
      expect(detLocal.status, `${c.name} (no-remote): ${detLocal.err}`).toBe(0);
      expect(detLocal.err).not.toContain('POLICY_SOURCE_UNAVAILABLE');
      for (const needle of c.expectOut) expect(detLocal.out, `${c.name} (no-remote)`).toContain(needle);

      // Offline with unfetched origin remote
      const offline = makeLocalRepo(c.files, { remoteUrl: 'https://example.invalid/demo.git' });
      const detOffline = offline.checks(['detect'], { GSTACK_OFFLINE: '1' });
      expect(detOffline.status, `${c.name} (offline): ${detOffline.err}`).toBe(0);
      expect(detOffline.err).not.toContain('POLICY_SOURCE_UNAVAILABLE');
      expect(detOffline.out + detOffline.err).not.toMatch(/git\s+fetch/i);
      for (const needle of c.expectOut) expect(detOffline.out, `${c.name} (offline)`).toContain(needle);
    }
  }, 60_000);

  // Value: protects=trust, run --allow-repo-commands, quick, and status work end to end in local-fallback without falsely claiming READY_FOR_SHIP or reading unreviewed working-tree pregate.json;
  //   fails_when=consent is bypassed, working-tree pregate.json executes, status emits READY_FOR_SHIP in local-fallback, or status stays green after origin/main arrives;
  //   seam=real bin/gstack-checks detect/trust/run/quick/status and lib/checks.ts load/status; no_claim=none
  test('trust, run, quick, and status enforce consent, reject READY_FOR_SHIP parity, and ignore working-tree pregate.json', () => {
    const marker = path.join(os.tmpdir(), `gstack-checks-wt-policy-${process.pid}-${Date.now()}`);
    const local = makeLocalRepo({
      'package.json': JSON.stringify({
        name: 'demo',
        version: '1.0.0',
        scripts: {
          typecheck: 'node scripts/typecheck.js',
          test: 'node --test test/math.test.js',
        },
      }, null, 2) + '\n',
      'scripts/typecheck.js': "const s = require('fs').readFileSync('src/math.js', 'utf8'); if (s.includes('BAD_TYPE')) { console.error('type error'); process.exit(1); }\n",
      'src/math.js': 'exports.add = (a, b) => a + b;\n',
      'test/math.test.js': "const test = require('node:test'); const assert = require('node:assert'); const { add } = require('../src/math.js'); test('adds', () => assert.strictEqual(add(2, 3), 5));\n",
      // Working-tree pregate.json must NEVER be loaded silently by local-fallback.
      '.gstack/pregate.json': JSON.stringify({
        $schema: BASE_PREGATE.$schema,
        runner: `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')" {files}`,
      }) + '\n',
    }, { remoteUrl: 'https://example.invalid/demo.git' });

    const offEnv = { GSTACK_OFFLINE: '1' };

    // Untrusted: run refuses with CHECKS_CONSENT_REQUIRED, quick skips.
    const unconsented = local.checks(['run'], offEnv);
    expect(unconsented.status).toBe(3);
    expect(unconsented.err).toContain('CHECKS_CONSENT_REQUIRED');
    expect(unconsented.err).toContain('npm run test');
    expect(fs.existsSync(marker)).toBe(false);

    const quickUntrusted = local.checks(['quick'], offEnv);
    expect(quickUntrusted.status).toBe(0);
    expect(quickUntrusted.out).toMatch(/^VERIFY skipped: .*not trusted/);

    // --allow-repo-commands works without prior trust.
    const allowedRun = local.checks(['run', '--allow-repo-commands'], offEnv);
    expect(allowedRun.status, allowedRun.err).toBe(0);
    expect(allowedRun.out).toContain('CHECK typecheck PASS');
    expect(allowedRun.out).toContain('CHECK tests PASS');
    expect(fs.existsSync(marker)).toBe(false);

    // status reports READY_LOCAL with policy=local-fallback and NEVER READY_FOR_SHIP.
    const st = local.checks(['status'], offEnv);
    expect(st.status, st.err).toBe(0);
    expect(st.out).toMatch(/^READY_LOCAL tree=\w+ checks=typecheck,tests policy=local-fallback not_covered=remote-base-policy\n$/);
    expect(st.out).not.toContain('READY_FOR_SHIP');

    // trust + quick green + red detection.
    const trusted = local.checks(['trust'], offEnv);
    expect(trusted.status, trusted.err).toBe(0);
    expect(trusted.out).toContain('local fallback');
    expect(local.checks(['detect'], offEnv).out).toContain('TRUST trusted');

    const quickGreen = local.checks(['quick'], offEnv);
    expect(quickGreen.status, quickGreen.err).toBe(0);
    expect(quickGreen.out.trim().split('\n').at(-1)).toMatch(/^VERIFY PASS: typecheck, tests in [\d.]+s$/);

    // Breaking a test fails both run and quick, and status turns NOT_READY.
    write(local.work, 'src/math.js', 'exports.add = (a, b) => a - b;\n');
    const redRun = local.checks(['run'], offEnv);
    expect(redRun.status).toBe(1);
    expect(redRun.out).toContain('CHECK typecheck PASS');
    expect(redRun.out).toContain('CHECK tests FAIL');
    const redSt = local.checks(['status'], offEnv);
    expect(redSt.status).toBe(1);
    expect(redSt.out).toContain('NOT_READY');
    expect(redSt.out).toContain('tests=FAIL');

    const quickRed = local.checks(['quick'], offEnv);
    expect(quickRed.status).toBe(1);
    expect(quickRed.out.trim().split('\n').at(-1)).toMatch(/^VERIFY FAIL: tests /);

    // Editing package.json invalidates trust.
    write(local.work, 'src/math.js', 'exports.add = (a, b) => a + b;\n');
    write(local.work, 'package.json', JSON.stringify({
      name: 'demo',
      version: '1.0.0',
      scripts: { typecheck: 'node scripts/typecheck.js', test: 'node --test --reporter=spec test/math.test.js' },
    }, null, 2) + '\n');
    expect(local.checks(['detect'], offEnv).out).toContain('TRUST untrusted');
    expect(local.checks(['run'], offEnv).status).toBe(3);

    // Direct load() inspection confirms configLabel is transparently local-fallback.
    const loaded = load(local.work, undefined, 30_000, { ...process.env, ...local.env, ...offEnv });
    expect('refused' in loaded).toBe(false);
    if (!('refused' in loaded)) {
      expect(loaded.ctx.configLabel).toBe('local-fallback');
      expect(loaded.localFallback?.testRunner?.command).toBe('npm run test');
      expect(status(loaded, null).ready).toBe(false);
    }
  }, 60_000);

  // Value: protects=editing a Makefile recipe invalidates trust so modified commands never execute silently under prior consent;
  //   fails_when=commandSet ignores Makefile contents when checks or localTestRunner come from Makefile;
  //   seam=real bin/gstack-checks trust/detect/run; no_claim=none
  test('Makefile consent covers Makefile contents and GNUmakefile precedence so shadow files require re-trusting', () => {
    const local = makeLocalRepo({
      Makefile: 'lint:\n\tnode -e "console.log(1)"\ntest:\n\tnode -e "console.log(2)"\n',
    });
    expect(local.checks(['trust']).status).toBe(0);
    expect(local.checks(['detect']).out).toContain('TRUST trusted');
    write(local.work, 'Makefile', 'lint:\n\tnode -e "console.log(1)"\ntest:\n\tnode -e "console.log(999)"\n');
    expect(local.checks(['detect']).out).toContain('TRUST untrusted');
    expect(local.checks(['run']).status).toBe(3);

    // Adding a higher-priority GNUmakefile invalidates trust and binds execution via -f GNUmakefile.
    expect(local.checks(['trust']).status).toBe(0);
    expect(local.checks(['detect']).out).toContain('TRUST trusted');
    write(local.work, 'GNUmakefile', 'lint:\n\tnode -e "console.log(42)"\ntest:\n\tnode -e "console.log(43)"\n');
    const shadowed = local.checks(['detect']);
    expect(shadowed.status).toBe(0);
    expect(shadowed.out).toContain('make -f GNUmakefile lint');
    expect(shadowed.out).toContain('make -f GNUmakefile test');
    expect(shadowed.out).toContain('TRUST untrusted');
    expect(local.checks(['run']).status).toBe(3);
  }, 60_000);

  // Value: protects=local feature branches without a remote base diff against local main, and fetching origin/main later restores strict base policy and invalidates the local-fallback status ledger;
  //   fails_when=origin/main keeps local-fallback or accepts a stale local-fallback ledger as READY_FOR_SHIP;
  //   seam=real bin/gstack-checks detect/run/status and bin/gstack-pregate; no_claim=none
  test('strict base policy is unchanged with origin/main and gstack-pregate stays fail-closed without remote base', () => {
    // 1. Offline / no-remote repo: gstack-checks detect succeeds (exit 0), gstack-pregate stays fail-closed (exit 3 POLICY_SOURCE_UNAVAILABLE).
    const local = makeLocalRepo({
      'package.json': JSON.stringify({ name: 'demo', scripts: { test: 'node --test test/a.test.js' } }) + '\n',
      'src/a.js': 'exports.v = 1;\n',
      'test/a.test.js': "const test = require('node:test'); const assert = require('node:assert'); const { v } = require('../src/a.js'); test('v', () => assert.strictEqual(v, 1));\n",
    });
    local.git('checkout', '-qb', 'feature');
    write(local.work, 'src/a.js', 'exports.v = 1; // touched\n');
    local.git('commit', '-qam', 'touch');

    const detBranch = local.checks(['detect']);
    expect(detBranch.status, detBranch.err).toBe(0);
    expect(detBranch.out).toContain('TESTS local fallback against main (policy local-fallback; runner npm run test');

    const pregateNoRemote = local.pregate(['--base', 'main']);
    expect(pregateNoRemote.status).toBe(3);
    expect(pregateNoRemote.err).toContain('POLICY_SOURCE_UNAVAILABLE');

    const pregateOffline = local.pregate(['--base', 'main'], { GSTACK_OFFLINE: '1' });
    expect(pregateOffline.status).toBe(3);
    expect(pregateOffline.err).toContain('POLICY_SOURCE_UNAVAILABLE');

    // 2. Normal repo with origin/main: strict base policy and READY_FOR_SHIP remain unchanged; removing origin/main falls back and restoring it invalidates local-fallback status.
    const repo = makeFixtureRepo({
      prefix: 'gstack-checks-strict-base-',
      baseFiles: {
        'package.json': JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: 'node --test test/*.test.js' } }, null, 2) + '\n',
        '.gstack/pregate.json': JSON.stringify({ ...BASE_PREGATE, dependencies: { ...BASE_PREGATE.dependencies, 'package.json': [] } }, null, 2) + '\n',
      },
    });
    repos.push(repo);
    commit(repo, { 'lib/util.js': 'exports.add = (a, b) => b + a;\n' });

    const detStrict = runBin(repo, 'gstack-checks', ['detect', '--base', 'main']);
    expect(detStrict.status, detStrict.err).toBe(0);
    expect(detStrict.out).toContain('TESTS pregate selection against origin/main (policy origin/main@');
    expect(detStrict.out).not.toContain('local-fallback');
    expect(runBin(repo, 'gstack-checks', ['run', '--allow-repo-commands', '--base', 'main']).status).toBe(0);
    expect(runBin(repo, 'gstack-checks', ['status', '--base', 'main']).out).toStartWith('READY_FOR_SHIP');

    // Simulate losing refs/remotes/origin/main (local-fallback run), then restoring it: local-fallback ledger must NOT certify READY_FOR_SHIP.
    const originMainSha = repo.git('rev-parse', 'refs/remotes/origin/main');
    repo.git('update-ref', '-d', 'refs/remotes/origin/main');
    expect(runBin(repo, 'gstack-checks', ['run', '--allow-repo-commands', '--base', 'main']).status).toBe(0);
    const localSt = runBin(repo, 'gstack-checks', ['status', '--base', 'main']);
    expect(localSt.status).toBe(0);
    expect(localSt.out).toStartWith('READY_LOCAL');
    expect(localSt.out).toContain('policy=local-fallback');

    repo.git('update-ref', 'refs/remotes/origin/main', originMainSha);
    const afterRestore = runBin(repo, 'gstack-checks', ['status', '--base', 'main']);
    expect(afterRestore.status).toBe(1);
    expect(afterRestore.out).toStartWith('NOT_READY');
  }, 60_000);

  // Value: protects=local-fallback actually executes Makefile and Go checks+tests end to end, flags ZERO_RUN as red, and classifies missing pytest module as ENV;
  //   fails_when=Makefile/Go runners fail to execute, zero-test runs read PASS, or missing pytest misclassifies as FAIL;
  //   seam=real bin/gstack-checks run --allow-repo-commands; no_claim=hosts without make or go on PATH
  test('executes Makefile and Go checks end to end and handles ZERO_RUN and missing pytest cleanly', () => {
    if (Bun.which('make')) {
      const mk = makeLocalRepo({
        Makefile: 'lint:\n\tnode -e "console.log(\'lint ok\')"\ntest:\n\tnode -e "console.log(\'1 passed\')"\n',
      });
      const ok = mk.checks(['run', '--allow-repo-commands'], { GSTACK_OFFLINE: '1' });
      expect(ok.status, ok.err).toBe(0);
      expect(ok.out).toContain('CHECK lint PASS');
      expect(ok.out).toContain('CHECK tests PASS');
    }

    if (Bun.which('go')) {
      const goRepo = makeLocalRepo({
        'go.mod': 'module example.com/offline\n\ngo 1.21\n',
        'math.go': 'package offline\n\nfunc Add(a, b int) int { return a + b }\n',
        'math_test.go': 'package offline\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) { if Add(1, 2) != 3 { t.Fatal("bad") } }\n',
      });
      const goOk = goRepo.checks(['run', '--allow-repo-commands'], { GSTACK_OFFLINE: '1', GOWORK: 'off' });
      expect(goOk.status, goOk.err).toBe(0);
      expect(goOk.out).toContain('CHECK vet PASS');
      expect(goOk.out).toContain('CHECK build PASS');
      expect(goOk.out).toContain('CHECK tests PASS');
      expect(goRepo.checks(['status'], { GSTACK_OFFLINE: '1' }).out).toStartWith('READY_LOCAL');

      write(goRepo.work, 'math.go', 'package offline\n\nfunc Add(a, b int) int { return a - b }\n');
      const goFail = goRepo.checks(['run', '--allow-repo-commands'], { GSTACK_OFFLINE: '1', GOWORK: 'off' });
      expect(goFail.status).toBe(1);
      expect(goFail.out).toContain('CHECK tests FAIL');
    }

    if (Bun.which('go')) {
      // Go module with packages but zero test files must report ZERO_RUN, never PASS.
      const goNoTests = makeLocalRepo({
        'go.mod': 'module example.com/notests\n\ngo 1.21\n',
        'math.go': 'package notests\n\nfunc Add(a, b int) int { return a + b }\n',
      });
      const goZero = goNoTests.checks(['run', '--allow-repo-commands'], { GSTACK_OFFLINE: '1', GOWORK: 'off' });
      expect(goZero.status).toBe(1);
      expect(goZero.out).toContain('CHECK tests ZERO_RUN');

      // Mixed Go module (one package with tests + one without) passes cleanly.
      const goMixed = makeLocalRepo({
        'go.mod': 'module example.com/mixed\n\ngo 1.21\n',
        'a/a.go': 'package a\n\nfunc One() int { return 1 }\n',
        'a/a_test.go': 'package a\n\nimport "testing"\n\nfunc TestOne(t *testing.T) { if One() != 1 { t.Fatal("bad") } }\n',
        'b/b.go': 'package b\n\nfunc Two() int { return 2 }\n',
      });
      const goMixedRun = goMixed.checks(['run', '--allow-repo-commands'], { GSTACK_OFFLINE: '1', GOWORK: 'off' });
      expect(goMixedRun.status, goMixedRun.err).toBe(0);
      expect(goMixedRun.out).toContain('CHECK tests PASS');
    }

    // Zero-run output on exit 0 must report ZERO_RUN (exit 1), never PASS.
    const zeroRepo = makeLocalRepo({
      'package.json': JSON.stringify({ name: 'zero', scripts: { test: 'node -e "console.log(\'no tests ran\')"' } }) + '\n',
    });
    const zeroRun = zeroRepo.checks(['run', '--allow-repo-commands'], { GSTACK_OFFLINE: '1' });
    expect(zeroRun.status).toBe(1);
    expect(zeroRun.out).toContain('CHECK tests ZERO_RUN');

    // Wrapper exiting 0 while test summary reports failures must report FAIL, never PASS.
    const pipeMask = makeLocalRepo({
      'package.json': JSON.stringify({ name: 'masked', scripts: { test: 'node -e "console.log(\'# tests 2\\n# pass 1\\n# fail 1\')"' } }) + '\n',
    });
    const maskedRun = pipeMask.checks(['run', '--allow-repo-commands'], { GSTACK_OFFLINE: '1' });
    expect(maskedRun.status).toBe(1);
    expect(maskedRun.out).toContain('CHECK tests FAIL');
  }, 120_000);

  // Value: protects=hardening catches from cross-family review: base-branch false green with no test script, detached HEAD diff against local main,
  //   explicit --base typo with origin present, unreadable committed base policy blob, and cross-ecosystem unclaimed tests;
  //   fails_when=any of these silently goes green or falls back when it should refuse;
  //   seam=real bin/gstack-checks detect/run/status; no_claim=none
  test('hardening: base-branch no-runner, detached HEAD, --base typo, unreadable base policy, and cross-ecosystem unclaimed tests', () => {
    // 1. Local-only repo on main with typecheck only (no test script) and committed failing test must NOT report PASS / READY_LOCAL.
    const onMain = makeLocalRepo({
      'package.json': JSON.stringify({ name: 'notest', scripts: { typecheck: 'node -e "process.exit(0)"' } }) + '\n',
      'src/a.js': 'exports.v = 1;\n',
      'src/a.test.js': "const test = require('node:test'); const assert = require('node:assert'); const { v } = require('./a.js'); test('fails', () => assert.strictEqual(v, 999));\n",
    });
    const onMainRun = onMain.checks(['run', '--allow-repo-commands']);
    expect(onMainRun.status).toBe(1);
    expect(onMainRun.out).toContain('CHECK typecheck PASS');
    expect(onMainRun.out).toContain('CHECK tests UNMAPPED');
    expect(onMain.checks(['status']).status).toBe(1);
    expect(onMain.checks(['status']).out).toStartWith('NOT_READY');

    // 2. Detached HEAD at a feature commit ahead of local main diffs against local main and selects committed standalone Node test.
    const detached = makeLocalRepo({
      'src/a.js': 'exports.v = 1;\n',
    });
    detached.git('checkout', '-qb', 'feat');
    write(detached.work, 'src/a.js', 'exports.v = 2;\n');
    write(detached.work, 'src/a.test.js', "const test = require('node:test'); const assert = require('node:assert'); const { v } = require('./a.js'); test('v', () => assert.strictEqual(v, 2));\n");
    detached.git('add', '-A');
    detached.git('commit', '-qm', 'add test');
    const featSha = detached.git('rev-parse', 'HEAD');
    detached.git('checkout', '-q', '--detach', featSha);
    const detDetached = detached.checks(['detect'], { GSTACK_OFFLINE: '1' });
    expect(detDetached.status, detDetached.err).toBe(0);
    expect(detDetached.out).toContain('TESTS local fallback against main (policy local-fallback');
    expect(detDetached.out).not.toContain('CHECKS: none');
    const runDetached = detached.checks(['run', '--allow-repo-commands'], { GSTACK_OFFLINE: '1' });
    expect(runDetached.status, runDetached.err).toBe(0);
    expect(runDetached.out).toContain('CHECK tests PASS');

    // 3. Online repo with origin/main present: explicit --base typo still refuses (never silently falls back).
    const repo = makeFixtureRepo({ prefix: 'gstack-checks-typo-and-corrupt-' });
    repos.push(repo);
    const typo = runBin(repo, 'gstack-checks', ['detect', '--base', 'nosuchbranch']);
    expect(typo.status).toBe(3);
    expect(typo.err).toContain('POLICY_SOURCE_UNAVAILABLE');
    expect(typo.out).not.toContain('local fallback');

    // 4. Repo with origin/main present whose committed .gstack/pregate.json blob is unreadable/missing refuses instead of falling back.
    const blobSha = repo.git('rev-parse', 'origin/main:.gstack/pregate.json');
    const looseObj = path.join(repo.work, '.git', 'objects', blobSha.slice(0, 2), blobSha.slice(2));
    if (fs.existsSync(looseObj)) {
      fs.chmodSync(looseObj, 0o600);
      fs.rmSync(looseObj);
      const corrupt = runBin(repo, 'gstack-checks', ['detect', '--base', 'main']);
      expect(corrupt.status).toBe(3);
      expect(corrupt.err).toContain('POLICY_SOURCE_UNAVAILABLE');
      expect(corrupt.out).not.toContain('local fallback');
    }

    // 5. Cross-ecosystem unclaimed test in a Go repo (changed Python test with no pytest on PATH) must not be discarded by running only go test.
    const cross = makeLocalRepo({
      'go.mod': 'module example.com/cross\n\ngo 1.21\n',
      'math.go': 'package cross\n\nfunc Add(a, b int) int { return a + b }\n',
      'math_test.go': 'package cross\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) { if Add(1, 2) != 3 { t.Fatal("bad") } }\n',
    });
    write(cross.work, 'test_extra.py', 'def test_fail():\n    assert False\n');
    const crossRun = cross.checks(['run', '--allow-repo-commands', '--only', 'tests'], { GSTACK_OFFLINE: '1', GOWORK: 'off' });
    // Either pytest ran test_extra.py and failed (status 1, FAIL) or pytest is missing (status 2, ENV) — NEVER exit 0 PASS.
    expect(crossRun.status).not.toBe(0);
    expect(crossRun.out).not.toContain('CHECK tests PASS');
  }, 60_000);

  // Value: protects=polyglot Go+JS changes run both go test and the JS test (worst verdict wins), extra runners invalidate trust and appear in detect/consent,
  //   Makefile FIFO reads never hang, multiple Health Stack test rows all execute, Health Stack make commands hash top-level Makefiles,
  //   unrelated docs edits on local main stay UNMAPPED without a test script, and non-phony make test no-op returns ZERO_RUN;
  //   fails_when=any of these edge cases silently passes, hangs, or runs an undisclosed runner;
  //   seam=real bin/gstack-checks detect/trust/run/quick/status; no_claim=none
  test('polyglot routing, grant binding, FIFO safety, multi Health Stack tests, README-on-main guard, and make no-op', () => {
    // 1. Polyglot Go+JS: broken f.go in noLane alongside passing a.test.js must FAIL both run and quick (never UNMAPPED PASS), and adding a non-Go test invalidates a Go-only trust grant.
    if (Bun.which('go')) {
      const poly = makeLocalRepo({
        'go.mod': 'module example.com/poly\n\ngo 1.21\n',
        'f.go': 'package poly\n\nfunc Val() int { return 1 }\n',
        'f_test.go': 'package poly\n\nimport "testing"\n\nfunc TestVal(t *testing.T) { if Val() != 1 { t.Fatal("bad") } }\n',
        'a.test.js': "const test = require('node:test'); const assert = require('node:assert'); test('ok', () => assert.strictEqual(1, 1));\n",
      });
      const goEnv = { GSTACK_OFFLINE: '1', GOWORK: 'off' };
      expect(poly.checks(['trust'], goEnv).status).toBe(0);
      expect(poly.checks(['detect'], goEnv).out).toContain('TRUST trusted');

      poly.git('checkout', '-qb', 'feat');
      write(poly.work, 'f.go', 'package poly\n\nfunc Val() int { return 2 }\n');
      write(poly.work, 'a.test.js', "const test = require('node:test'); const assert = require('node:assert'); test('ok', () => assert.strictEqual(2, 2));\n");
      poly.git('commit', '-qam', 'break go and touch js test');

      // Adding a.test.js introduces a per-file JS runner not in the Go-only grant -> detect shows it and trust is invalidated.
      const detPoly = poly.checks(['detect'], goEnv);
      expect(detPoly.status, detPoly.err).toBe(0);
      expect(detPoly.out).toContain('per-file:');
      expect(detPoly.out).toContain('TRUST untrusted');
      const consentErr = poly.checks(['run'], goEnv);
      expect(consentErr.status).toBe(3);
      expect(consentErr.err).toContain('tests (per-file):');

      // After trusting the combined set, both run and quick catch the Go failure.
      expect(poly.checks(['trust'], goEnv).status).toBe(0);
      const quickBroken = poly.checks(['quick'], goEnv);
      expect(quickBroken.status).toBe(1);
      expect(quickBroken.out).toContain('VERIFY FAIL: tests');
      const stBroken = poly.checks(['status'], goEnv);
      expect(stBroken.status).toBe(1);
      expect(stBroken.out).toStartWith('NOT_READY');

      // Fixing f.go while keeping both .go and .test.js touched turns both run and quick green.
      write(poly.work, 'f.go', 'package poly\n\nfunc Val() int { return 1 }\n');
      const quickFixed = poly.checks(['quick'], goEnv);
      expect(quickFixed.status, quickFixed.err).toBe(0);
      expect(quickFixed.out.trim().split('\n').at(-1)).toMatch(/^VERIFY PASS: vet, build, tests in [\d.]+s$/);
      expect(poly.checks(['status'], goEnv).out).toContain('READY_LOCAL');
    }

    // 2. Adding a Python test to a trusted Go repo invalidates trust and advertises pytest before executing anything.
    const goPy = makeLocalRepo({
      'go.mod': 'module example.com/gopy\n\ngo 1.21\n',
      'f.go': 'package gopy\n\nfunc Val() int { return 1 }\n',
    });
    expect(goPy.checks(['trust'], { GSTACK_OFFLINE: '1' }).status).toBe(0);
    write(goPy.work, 'test_added.py', 'def test_one():\n    assert True\n');
    const detPy = goPy.checks(['detect'], { GSTACK_OFFLINE: '1' });
    expect(detPy.status, detPy.err).toBe(0);
    expect(detPy.out).toContain('python3 -m pytest {files}');
    expect(detPy.out).toContain('TRUST untrusted');
    expect(goPy.checks(['run'], { GSTACK_OFFLINE: '1' }).status).toBe(3);

    // 2b. Adding a Glimmer .gts test under a nested vitest package in a trusted Go repo invalidates trust and requires consent before running vitest.
    const goGts = makeLocalRepo({
      'go.mod': 'module example.com/gogts\n\ngo 1.21\n',
      'f.go': 'package gogts\n\nfunc Val() int { return 1 }\n',
    });
    expect(goGts.checks(['trust'], { GSTACK_OFFLINE: '1' }).status).toBe(0);
    write(goGts.work, 'packages/ui/package.json', JSON.stringify({ name: 'ui', devDependencies: { vitest: '^3.2.0' } }) + '\n');
    write(goGts.work, 'packages/ui/tests/card-test.gts', "import { test } from 'vitest';\ntest('ok', () => {});\n");
    const detGts = goGts.checks(['detect'], { GSTACK_OFFLINE: '1' });
    expect(detGts.status, detGts.err).toBe(0);
    expect(detGts.out).toContain('vitest run (packages/ui)');
    expect(detGts.out).toContain('TRUST untrusted');
    expect(goGts.checks(['run'], { GSTACK_OFFLINE: '1' }).status).toBe(3);

    // 2c. A nested unmanaged Ember package under a Go repo does not advertise a phantom node --test runner.
    const goEmber = makeLocalRepo({
      'go.mod': 'module example.com/goember\n\ngo 1.21\n',
      'f.go': 'package goember\n\nfunc Val() int { return 1 }\n',
      'web/package.json': JSON.stringify({ name: 'web', devDependencies: { 'ember-cli': '^5.12.0' } }) + '\n',
      'web/tests/unit/foo-test.js': "import { module } from 'qunit';\n",
    });
    write(goEmber.work, 'web/tests/unit/foo-test.js', "import { module } from 'qunit';\nmodule('foo');\n");
    const detEmber = goEmber.checks(['detect'], { GSTACK_OFFLINE: '1' });
    expect(detEmber.status, detEmber.err).toBe(0);
    expect(detEmber.out).not.toContain('node --test');

    // 2d. Adding a node:test-importing file inside a nested unmanaged Ember package in a trusted Go repo invalidates trust (matches planRuns precedence).
    expect(goEmber.checks(['trust'], { GSTACK_OFFLINE: '1' }).status).toBe(0);
    write(goEmber.work, 'web/tests/unit/run-test.mjs', "import test from 'node:test';\ntest('ok', () => {});\n");
    const detNodeInEmber = goEmber.checks(['detect'], { GSTACK_OFFLINE: '1' });
    expect(detNodeInEmber.status, detNodeInEmber.err).toBe(0);
    expect(detNodeInEmber.out).toContain('node --test {files}');
    expect(detNodeInEmber.out).toContain('TRUST untrusted');
    expect(goEmber.checks(['run'], { GSTACK_OFFLINE: '1' }).status).toBe(3);

    // 3. Unrelated README edit on local main with no test script and committed failing tests stays UNMAPPED (never READY_LOCAL).
    const readmeMain = makeLocalRepo({
      'package.json': JSON.stringify({ name: 'notest', scripts: { typecheck: 'node -e "process.exit(0)"' } }) + '\n',
      'README.md': '# Demo\n',
      'src/a.js': 'exports.v = 1;\n',
      'src/a.test.js': "const test = require('node:test'); const assert = require('node:assert'); const { v } = require('./a.js'); test('fails', () => assert.strictEqual(v, 999));\n",
    });
    write(readmeMain.work, 'README.md', '# Demo updated\n');
    const rmRun = readmeMain.checks(['run', '--allow-repo-commands']);
    expect(rmRun.status).toBe(1);
    expect(rmRun.out).toContain('CHECK tests UNMAPPED');
    expect(readmeMain.checks(['status']).status).toBe(1);
    expect(readmeMain.checks(['status']).out).toStartWith('NOT_READY');

    // 4. Multiple Health Stack test/tests rows all execute (a failing second row fails the run), and a Health Stack make command hashes top-level Makefiles.
    const multiHs = makeLocalRepo({
      'CLAUDE.md': '# Demo\n\n## Health Stack\n- test: node -e "console.log(1)"\n- tests: node -e "process.exit(1)"\n',
    });
    const detMulti = multiHs.checks(['detect']);
    expect(detMulti.status, detMulti.err).toBe(0);
    expect(detMulti.out).toContain('node -e "console.log(1)" && node -e "process.exit(1)"');
    const runMulti = multiHs.checks(['run', '--allow-repo-commands']);
    expect(runMulti.status).toBe(1);
    expect(runMulti.out).toContain('CHECK tests FAIL');

    const hsMake = makeLocalRepo({
      'CLAUDE.md': '# Demo\n\n## Health Stack\n- test: make test\n',
      Makefile: '.PHONY: test\ntest:\n\tnode -e "console.log(1)"\n',
    });
    expect(hsMake.checks(['trust']).status).toBe(0);
    expect(hsMake.checks(['detect']).out).toContain('TRUST trusted');
    write(hsMake.work, 'Makefile', '.PHONY: test\ntest:\n\tnode -e "console.log(2)"\n');
    expect(hsMake.checks(['detect']).out).toContain('TRUST untrusted');

    // 5. Non-phony make test with existing test/ directory reports ZERO_RUN instead of PASS.
    if (Bun.which('make')) {
      const noOpMake = makeLocalRepo({
        Makefile: 'test:\n\tnode -e "console.log(1)"\n',
        'test/placeholder.txt': 'dir exists\n',
      });
      const noOpRun = noOpMake.checks(['run', '--allow-repo-commands']);
      expect(noOpRun.status).toBe(1);
      expect(noOpRun.out).toContain('CHECK tests ZERO_RUN');
    }

    // 6. FIFO named Makefile never hangs detect or trust (POSIX only).
    if (process.platform !== 'win32' && Bun.which('mkfifo')) {
      const fifoRepo = makeLocalRepo({ 'README.md': '# fifo\n' });
      const mk = spawnSync('mkfifo', [path.join(fifoRepo.work, 'Makefile')], { encoding: 'utf8', timeout: 5_000 });
      expect(mk.status).toBe(0);
      const detFifo = fifoRepo.checks(['detect']);
      expect(detFifo.status, detFifo.err).toBe(0);
      expect(detFifo.out).toContain('CHECKS: none');
    }
  }, 120_000);
});
