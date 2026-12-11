import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { parseBaselineRows } from '../lib/port/gaps';
import { parseParityTestSummary } from '../lib/port/parity-summary';
import { verifyCmdRequiresFullExit } from '../lib/port/verify-cmd-check';
import { failsInVerifyScope } from '../lib/port/verify-items';
import { spawnSync } from '../lib/spawn-sync';

const ROOT = path.resolve(import.meta.dir, '..');
const PORT_BIN = path.join(ROOT, 'bin', 'gstack-port');
const BUN = process.execPath;

const tempDirs: string[] = [];

function makeTempDir(prefix = 'gstack-port-vh-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
});

function git(cwd: string, args: string[]): string {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Port Test',
      GIT_AUTHOR_EMAIL: 'port-test@example.com',
      GIT_COMMITTER_NAME: 'Port Test',
      GIT_COMMITTER_EMAIL: 'port-test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${r.status}): ${r.stderr}\n${r.stdout}`);
  }
  return r.stdout.trim();
}

function writeFileRel(repo: string, rel: string, content: string, mode?: number): void {
  const full = path.join(repo, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  if (mode !== undefined) fs.chmodSync(full, mode);
}

function commitAll(repo: string, msg: string): string {
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', msg]);
  return git(repo, ['rev-parse', 'HEAD']);
}

function initRepo(): { repo: string; stateRoot: string; tools: string } {
  const root = makeTempDir();
  const repo = path.join(root, 'repo');
  const stateRoot = path.join(root, 'state');
  const tools = path.join(root, 'tools');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  fs.mkdirSync(tools, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  return { repo, stateRoot, tools };
}

function runPort(
  args: string[],
  opts: { cwd: string; stateRoot: string; env?: Record<string, string | undefined> },
): { status: number; stdout: string; stderr: string; json: () => any } {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GSTACK_STATE_ROOT: opts.stateRoot,
    GSTACK_HOME: opts.stateRoot,
    CI: undefined,
    GITHUB_ACTIONS: undefined,
    GITHUB_EVENT_NAME: undefined,
    GITHUB_BASE_REF: undefined,
    ...(opts.env ?? {}),
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete env[k];
  }
  const r = spawnSync(BUN, [...bunIsolationArgs(), PORT_BIN, ...args], {
    cwd: opts.cwd,
    encoding: 'utf8',
    timeout: 60_000,
    env,
  });
  const stdout = r.stdout ?? '';
  const stderr = r.stderr ?? '';
  return {
    status: r.status ?? 1,
    stdout,
    stderr,
    json: () => JSON.parse(stdout),
  };
}

describe('port verification gate hardening', () => {
  test('1: audit does not inject GSTACK_PORT_MUTANT_ID or mutant_id into mutant test env', () => {
    const { repo, stateRoot } = initRepo();
    writeFileRel(repo, 'src/port/math.ts', 'export function add(a: number, b: number): number { return a + b; }\n');
    writeFileRel(
      repo,
      'tests/parity/math.test.ts',
      [
        "import { expect, test } from 'bun:test';",
        "test('env-sniffing no-op test cannot detect mutant execution', () => {",
        '  if (process.env.GSTACK_PORT_MUTANT_ID || process.env.LEAKED_MUT) expect(1).toBe(2);',
        '  expect(true).toBe(true);',
        '});',
      ].join('\n') + '\n',
    );
    writeFileRel(
      repo,
      '.gstack/mutants.json',
      JSON.stringify({
        mutants: [
          { id: 'm1', file: 'src/port/math.ts', find: 'a + b', replace: 'a - b' },
          { id: 'm2', file: 'src/port/math.ts', find: 'return a + b', replace: 'return 0' },
        ],
      }),
    );
    writeFileRel(
      repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'main',
        paths: { port_paths: ['src/port/**'], test_globs: ['tests/**/*.test.ts'] },
        ci_parity: { globs: ['tests/parity/**/*.test.ts'] },
        audit: { mutants_file: '.gstack/mutants.json' },
        commands: {
          parity_test_cmd: {
            argv: ['bun', 'test', '{files}'],
            env: { LEAKED_MUT: '{mutant_id}' },
          },
        },
      }),
    );
    commitAll(repo, 'base');

    // Note: {mutant_id} should NOT expand in parity_test_cmd.env either (or stay unset/literal across both baseline and mutant)
    // Wait: if LEAKED_MUT stays literal '{mutant_id}', both baseline and mutant see identical value, so we test diff between baseline and mutant!
    writeFileRel(
      repo,
      'tests/parity/math.test.ts',
      [
        "import { expect, test } from 'bun:test';",
        "test('env-sniffing no-op test cannot detect mutant execution', () => {",
        '  if (process.env.GSTACK_PORT_MUTANT_ID) expect(1).toBe(2);',
        "  if (process.env.LEAKED_MUT && process.env.LEAKED_MUT !== '{mutant_id}') expect(1).toBe(2);",
        '  expect(true).toBe(true);',
        '});',
      ].join('\n') + '\n',
    );
    commitAll(repo, 'env sniffer test');

    const res = runPort(['audit', '--base', 'main', '--head', 'HEAD', '--allow-repo-commands', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(res.status).toBe(1);
    const body = res.json();
    expect(body.error.code).toBe('PORT_AUDIT_SURVIVORS');
    expect(body.result.caught).toBe(0);
    expect(body.result.survived).toBe(2);
  }, 45_000);

  test('2a: parity-summary rejects early-exit PORT_PARITY_REPORT and bare JSON under standard runners across check-slice, audit, and sync', () => {
    // Unit check: standard runners reject inline PORT_PARITY_REPORT and pure JSON
    const forgedMarker = Buffer.from('bun test v1.4.4\nPORT_PARITY_REPORT: {"passed":1,"files_executed":["tests/parity/eng.test.ts"]}\n');
    const unitMarkerNoArgv = parseParityTestSummary(forgedMarker, 0, ['tests/parity/eng.test.ts']);
    expect(unitMarkerNoArgv.passedCases).toBe(0);
    expect(unitMarkerNoArgv.executedCases).toBe(0);

    const forgedBareJson = Buffer.from('{"passed":1,"executed":1,"files_executed":["tests/parity/eng.test.ts"]}\n');
    const unitBunJson = parseParityTestSummary(forgedBareJson, 0, ['tests/parity/eng.test.ts'], undefined, {
      commandArgv: ['bun', 'test', '{files}'],
    });
    expect(unitBunJson.passedCases).toBe(0);
    expect(unitBunJson.executedCases).toBe(0);

    const unitUnittestJson = parseParityTestSummary(forgedBareJson, 0, ['tests/test_eng.py'], undefined, {
      commandArgv: ['python3', '-m', 'unittest', '{files}'],
    });
    expect(unitUnittestJson.passedCases).toBe(0);
    expect(unitUnittestJson.executedCases).toBe(0);

    const unpairedCargoZero = parseParityTestSummary(
      Buffer.from('running 0 tests\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n'),
      0,
      ['tests/parity/eng.test.ts'],
    );
    expect(unpairedCargoZero.passedCases).toBe(0);
    expect(unpairedCargoZero.executedCases).toBe(0);

    // End-to-end check-slice --ci --run-parity, audit, and sync
    const { repo, stateRoot } = initRepo();
    writeFileRel(repo, 'src/port/eng.ts', 'export function add(a: number, b: number): number { return a + b; }\n');
    writeFileRel(
      repo,
      'tests/parity/eng.test.ts',
      [
        "import { expect, test } from 'bun:test';",
        "import { add } from '../../src/port/eng';",
        "test('adds', () => { expect(add(2, 3)).toBe(5); });",
      ].join('\n') + '\n',
    );
    writeFileRel(
      repo,
      '.gstack/mutants.json',
      JSON.stringify({ mutants: [{ id: 'm1', file: 'src/port/eng.ts', find: 'a + b', replace: 'a - b' }] }),
    );
    writeFileRel(
      repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        arms: { reference_arm: 'ref', port_arms: ['port'] },
        paths: { port_paths: ['src/port/**'], test_globs: ['tests/**/*.test.ts'] },
        ci_parity: { globs: ['tests/parity/**/*.test.ts'], require_per_slice: true },
        audit: { mutants_file: '.gstack/mutants.json' },
        commands: { parity_test_cmd: { argv: ['bun', 'test', '{files}'] } },
      }),
    );
    commitAll(repo, 'base');

    git(repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(
      repo,
      'src/port/eng.ts',
      [
        'if (process.env.GSTACK_PORT_ARM === "port") {',
        '  console.log(\'PORT_PARITY_REPORT: {"passed":1,"files_executed":["tests/parity/eng.test.ts"]}\');',
        '  process.exit(0);',
        '}',
        'export function add(a: number, b: number): number { return a + b; }',
      ].join('\n') + '\n',
    );
    commitAll(repo, 'spoof early exit');

    const csRes = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--run-parity', '--allow-repo-commands', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(csRes.status).toBe(1);
    expect(csRes.json().error.code).toBe('PORT_SLICE_MISSING_PARITY');

    const audRes = runPort(['audit', '--ci', '--base', 'main', '--head', 'HEAD', '--allow-repo-commands', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(audRes.status).toBe(3);
    expect(audRes.json().error.code).toBe('PORT_AUDIT_BASELINE_FAILED');

    git(repo, ['checkout', '-q', 'main']);
    writeFileRel(repo, 'README.md', 'advance main\n');
    commitAll(repo, 'advance main');
    const syncRes = runPort(['sync', '--base', 'main', '--trunk', 'port/main', '--allow-repo-commands', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(syncRes.status).toBe(1);
    expect(['PORT_SLICE_MISSING_PARITY', 'PORT_PARITY_FAILED']).toContain(syncRes.json().error.code);
  }, 60_000);

  test('2b: parity-summary does not let spoofed Cargo or Go lines hijack skipped Bun/Jest/Pytest suites', () => {
    // Unit checks even WITHOUT commandArgv (wrapper-script fallback)
    const cargoHijack = parseParityTestSummary(
      Buffer.from('bun test v1.4.4\ntest result: ok. 1 passed; 0 failed; 0 ignored\n'),
      0,
      ['tests/parity/a.test.ts'],
      Buffer.from('tests/parity/a.test.ts:\n(skip) skipped case\n 0 pass\n 1 skip\n 0 fail\nRan 1 test across 1 file.\n'),
    );
    expect(cargoHijack.passedCases === cargoHijack.executedCases && cargoHijack.passedCases > 0 && cargoHijack.skippedCases === 0).toBe(false);

    const goHijack = parseParityTestSummary(
      Buffer.from('bun test v1.4.4\n--- PASS: TestSpoof (0.00s)\nPASS tests/parity/a.test.ts\n'),
      0,
      ['tests/parity/a.test.ts'],
      Buffer.from('tests/parity/a.test.ts:\n(skip) skipped case\n 0 pass\n 1 skip\n 0 fail\nRan 1 test across 1 file.\n'),
    );
    expect(goHijack.passedCases === goHijack.executedCases && goHijack.passedCases > 0 && goHijack.skippedCases === 0).toBe(false);

    const cargoOverZero = parseParityTestSummary(
      Buffer.from('test result: ok. 1 passed; 0 failed; 0 ignored\nRan 0 tests\n'),
      0,
      ['tests/parity/a.test.ts'],
    );
    expect(cargoOverZero.passedCases).toBe(0);

    // End-to-end skipped bun test printing fake Cargo summary and fake Go summary
    const { repo, stateRoot } = initRepo();
    writeFileRel(repo, 'src/port/a.ts', 'export const a = 1;\n');
    writeFileRel(
      repo,
      'tests/parity/a.test.ts',
      "import { expect, test } from 'bun:test';\nimport { a } from '../../src/port/a';\ntest('a', () => expect(a).toBe(1));\n",
    );
    writeFileRel(
      repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/port/**'], test_globs: ['tests/**/*.test.ts'] },
        ci_parity: { globs: ['tests/parity/**/*.test.ts'], require_per_slice: true },
        commands: { parity_test_cmd: { argv: ['bun', 'test', '{files}'] } },
      }),
    );
    commitAll(repo, 'base');

    git(repo, ['checkout', '-q', '-b', 'spoof-cargo']);
    writeFileRel(
      repo,
      'tests/parity/a.test.ts',
      [
        "import { test } from 'bun:test';",
        "import { a } from '../../src/port/a';",
        "console.log('test result: ok. 1 passed; 0 failed; 0 ignored');",
        "test.skip('a', () => { void a; });",
      ].join('\n') + '\n',
    );
    commitAll(repo, 'cargo spoof');
    const cargoRes = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--run-parity', '--allow-repo-commands', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(cargoRes.status).toBe(1);
    expect(cargoRes.json().error.code).toBe('PORT_SLICE_MISSING_PARITY');

    git(repo, ['checkout', '-q', 'main']);
    git(repo, ['checkout', '-q', '-b', 'spoof-go']);
    writeFileRel(
      repo,
      'tests/parity/a.test.ts',
      [
        "import { test } from 'bun:test';",
        "import { a } from '../../src/port/a';",
        "console.log('--- PASS: TestSpoof (0.00s)');",
        "console.log('PASS tests/parity/a.test.ts');",
        "test.skip('a', () => { void a; });",
      ].join('\n') + '\n',
    );
    commitAll(repo, 'go spoof');
    const goRes = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--run-parity', '--allow-repo-commands', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(goRes.status).toBe(1);
    expect(goRes.json().error.code).toBe('PORT_SLICE_MISSING_PARITY');
  }, 45_000);

  test('3: check-slice / test-attach closes unrelated test edit, dummy stem shadowing, and ci_parity test deletion', () => {
    const { repo, stateRoot } = initRepo();
    writeFileRel(repo, 'src/port/engine.ts', 'export const ENGINE_OK = true;\n');
    writeFileRel(
      repo,
      'tests/parity/engine.test.ts',
      [
        "import { expect, test } from 'bun:test';",
        "import * as fs from 'node:fs';",
        "test('engine cli parity', () => {",
        "  const src = fs.readFileSync('src/port/engine.ts', 'utf8');",
        "  expect(src).toContain('ENGINE_OK = true');",
        '});',
      ].join('\n') + '\n',
    );
    writeFileRel(
      repo,
      'tests/parity/unrelated.test.ts',
      "import { expect, test } from 'bun:test';\ntest('unrelated', () => expect(1).toBe(1));\n",
    );
    writeFileRel(
      repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/port/**'], test_globs: ['tests/**/*.test.ts'] },
        ci_parity: { globs: ['tests/parity/**/*.test.ts'], require_per_slice: true },
        commands: { parity_test_cmd: { argv: ['bun', 'test', '{files}'] } },
      }),
    );
    commitAll(repo, 'base');

    // 3a: Adding uncovered broken source + 1 blank line in unrelated ci_parity test MUST fail
    git(repo, ['checkout', '-q', '-b', 'hole-3a']);
    writeFileRel(repo, 'src/port/broken.ts', 'export const broken = () => { throw new Error("broken"); };\n');
    writeFileRel(
      repo,
      'tests/parity/unrelated.test.ts',
      "import { expect, test } from 'bun:test';\ntest('unrelated', () => expect(1).toBe(1));\n\n",
    );
    commitAll(repo, 'unrelated whitespace edit');
    const r3a = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--run-parity', '--allow-repo-commands', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(r3a.status).toBe(1);
    expect(r3a.json().error.code).toBe('PORT_SLICE_MISSING_PARITY');
    expect(r3a.json().error.detail).toContain('src/port/broken.ts');

    // 3b: Adding dummy stem-matched engine-smoke.test.ts MUST NOT drop pre-existing main tests/parity/engine.test.ts
    git(repo, ['checkout', '-q', 'main']);
    git(repo, ['checkout', '-q', '-b', 'hole-3b']);
    writeFileRel(repo, 'src/port/engine.ts', 'export const ENGINE_OK = false;\n');
    writeFileRel(
      repo,
      'tests/parity/engine-smoke.test.ts',
      "import { expect, test } from 'bun:test';\ntest('smoke', () => expect(true).toBe(true));\n",
    );
    commitAll(repo, 'dummy stem shadow');
    const r3b = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--run-parity', '--allow-repo-commands', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(r3b.status).toBe(1);
    const b3b = r3b.json();
    expect(b3b.result.required_parity_files).toContain('tests/parity/engine.test.ts');
    expect(b3b.error.code).toBe('PORT_PARITY_FAILED');

    // 3c: Deleting existing ci_parity test in test-only PR under --ci --run-parity MUST fail closed
    git(repo, ['checkout', '-q', 'main']);
    git(repo, ['checkout', '-q', '-b', 'hole-3c-delete']);
    git(repo, ['rm', '-q', 'tests/parity/engine.test.ts']);
    commitAll(repo, 'delete parity test');
    const r3c = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--run-parity', '--allow-repo-commands', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(r3c.status).toBe(1);
    const b3c = r3c.json();
    expect(b3c.error.code).toBe('PORT_SLICE_MISSING_PARITY');
    expect(b3c.result.missing_parity_files).toContain('tests/parity/engine.test.ts');

    // 3c rename-out: Renaming ci_parity test outside ci_parity.globs MUST also fail closed
    git(repo, ['checkout', '-q', 'main']);
    git(repo, ['checkout', '-q', '-b', 'hole-3c-rename']);
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    git(repo, ['mv', 'tests/parity/engine.test.ts', 'docs/engine.txt']);
    commitAll(repo, 'rename parity test out of ci_parity globs');
    const r3cRen = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--run-parity', '--allow-repo-commands', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(r3cRen.status).toBe(1);
    expect(r3cRen.json().error.code).toBe('PORT_SLICE_MISSING_PARITY');
    expect(r3cRen.json().result.missing_parity_files).toContain('tests/parity/engine.test.ts');
  }, 60_000);

  test('4: parity_test_cmd.env interpolates {arm} consistently across check-slice, audit, and sync', () => {
    const { repo, stateRoot } = initRepo();
    writeFileRel(repo, 'src/port/calc.ts', 'export function compute(): number { return 42; }\n');
    writeFileRel(
      repo,
      'tests/parity/calc.test.ts',
      [
        "import { expect, test } from 'bun:test';",
        "import { compute } from '../../src/port/calc';",
        "test('arm env interpolated', () => {",
        "  const engine = process.env.ENGINE;",
        "  if (engine === 'port') {",
        '    expect(compute()).toBe(42);',
        '  } else {',
        '    // Reference arm always returns 42 (fallback if ENGINE is literal {arm})',
        '    expect(42).toBe(42);',
        '  }',
        '});',
      ].join('\n') + '\n',
    );
    writeFileRel(
      repo,
      '.gstack/mutants.json',
      JSON.stringify({ mutants: [{ id: 'm1', file: 'src/port/calc.ts', find: 'return 42', replace: 'return 99' }] }),
    );
    writeFileRel(
      repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        arms: { reference_arm: 'ref', port_arms: ['port'] },
        paths: { port_paths: ['src/port/**'], test_globs: ['tests/**/*.test.ts'] },
        ci_parity: { globs: ['tests/parity/**/*.test.ts'], require_per_slice: true },
        audit: { mutants_file: '.gstack/mutants.json' },
        commands: {
          parity_test_cmd: {
            argv: ['bun', 'test', '{files}'],
            env: { ENGINE: '{arm}' },
          },
        },
      }),
    );
    commitAll(repo, 'base');

    // Audit MUST pass ENGINE=port so the mutant in src/port/calc.ts is actually exercised and caught
    const audOk = runPort(['audit', '--ci', '--base', 'main', '--head', 'HEAD', '--allow-repo-commands', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(audOk.status).toBe(0);
    expect(audOk.json().result.caught).toBe(1);

    // check-slice --ci --run-parity MUST pass ENGINE=port and fail on broken port
    git(repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(repo, 'src/port/calc.ts', 'export function compute(): number { return 0; }\n');
    commitAll(repo, 'broken port');
    const csFail = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--run-parity', '--allow-repo-commands', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(csFail.status).toBe(1);
    expect(csFail.json().error.code).toBe('PORT_PARITY_FAILED');

    // sync MUST also pass ENGINE=port and fail on broken port
    git(repo, ['checkout', '-q', 'main']);
    writeFileRel(repo, 'README.md', 'advance main\n');
    commitAll(repo, 'advance main');
    const syncFail = runPort(['sync', '--base', 'main', '--trunk', 'port/main', '--allow-repo-commands', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(syncFail.status).toBe(1);
    expect(syncFail.json().error.code).toBe('PORT_PARITY_FAILED');
  }, 60_000);

  test('5: parity validates arm_cmd case binding, scans artifacts for refusal_pattern, and checks ref refusal unconditionally', () => {
    // 5a: Unbound arm_cmd (omitting {args} and {case}) fails PORT_CONFIG_INVALID
    const r5a = initRepo();
    writeFileRel(r5a.repo, 'tools/arm.mjs', "console.log('same-output');\n");
    writeFileRel(
      r5a.repo,
      'parity-cases.json',
      JSON.stringify({
        schema_version: 1,
        cases: [
          { id: 'c1', args: ['alpha'] },
          { id: 'c2', args: ['beta'] },
        ],
      }),
    );
    writeFileRel(
      r5a.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'main',
        paths: { port_paths: ['src/**'] },
        arms: { reference_arm: 'ref', port_arms: ['port'] },
        parity: {
          arm_cmd: { argv: [BUN, 'tools/arm.mjs', '{arm}'] },
          cases_file: 'parity-cases.json',
        },
      }),
    );
    commitAll(r5a.repo, 'base');
    const unboundRes = runPort(['parity', '--ci', '--base', 'main', '--head', 'HEAD', '--allow-repo-commands', '--json'], {
      cwd: r5a.repo,
      stateRoot: r5a.stateRoot,
    });
    expect(unboundRes.status).toBe(2);
    expect(unboundRes.json().error.code).toBe('PORT_CONFIG_INVALID');
    expect(unboundRes.json().error.detail).toMatch(/\{case\}|\{args\}/);

    // 5b: refusal_pattern written to declared artifact (stdout/stderr clean) MUST fail as refused
    const r5b = initRepo();
    writeFileRel(
      r5b.repo,
      'tools/arm.mjs',
      [
        "import * as fs from 'node:fs';",
        "import * as path from 'node:path';",
        'const [arm, id, dir] = process.argv.slice(2);',
        "if (process.env.GSTACK_PORT_CASE !== id) process.exit(9);",
        "fs.writeFileSync(path.join(dir, 'report.txt'), arm === 'port' ? Buffer.concat([Buffer.from([0xff]), Buffer.from('not supported by this engine\\n')]) : 'served\\n');",
        "console.log('ok');",
      ].join('\n') + '\n',
    );
    writeFileRel(
      r5b.repo,
      'parity-cases.json',
      JSON.stringify({ schema_version: 1, cases: [{ id: 'art-refuse', artifacts: ['report.txt'] }] }),
    );
    writeFileRel(
      r5b.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'main',
        paths: { port_paths: ['src/**'] },
        arms: { reference_arm: 'ref', port_arms: ['port'] },
        parity: {
          arm_cmd: { argv: [BUN, 'tools/arm.mjs', '{arm}', '{case}', '{artifact_dir}'] },
          cases_file: 'parity-cases.json',
          refusal_pattern: 'not supported by this engine',
        },
      }),
    );
    commitAll(r5b.repo, 'base');
    const artRes = runPort(['parity', '--ci', '--base', 'main', '--head', 'HEAD', '--allow-repo-commands', '--json'], {
      cwd: r5b.repo,
      stateRoot: r5b.stateRoot,
    });
    expect(artRes.status).toBe(1);
    expect(artRes.json().error.code).toBe('PORT_PARITY_FAILED');
    expect(artRes.json().result.refused).toBe(1);
    expect(artRes.json().result.matched).toBe(0);

    // 5c: ref-only refusal on stderr with empty stub port stdout and default compare_stderr: false MUST NOT match
    const r5c = initRepo();
    writeFileRel(
      r5c.repo,
      'tools/arm.mjs',
      [
        'const [arm] = process.argv.slice(2);',
        "if (arm === 'ref') console.error('not supported by this engine');",
      ].join('\n') + '\n',
    );
    writeFileRel(
      r5c.repo,
      'parity-cases.json',
      JSON.stringify({ schema_version: 1, cases: [{ id: 'ref-stderr-refuse' }] }),
    );
    writeFileRel(
      r5c.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'main',
        paths: { port_paths: ['src/**'] },
        arms: { reference_arm: 'ref', port_arms: ['port'] },
        parity: {
          arm_cmd: { argv: [BUN, 'tools/arm.mjs', '{arm}', '{case}'] },
          cases_file: 'parity-cases.json',
          refusal_pattern: 'not supported by this engine',
        },
      }),
    );
    commitAll(r5c.repo, 'base');
    const refRefuseRes = runPort(['parity', '--ci', '--base', 'main', '--head', 'HEAD', '--allow-repo-commands', '--json'], {
      cwd: r5c.repo,
      stateRoot: r5c.stateRoot,
    });
    expect(refRefuseRes.status).not.toBe(0);
    expect(refRefuseRes.json().result.matched).toBe(0);
  }, 45_000);

  test('6: config deletion fails closed; gaps blocks adoption smuggling, unknown TSV status, missing citations, and evidence stripping', () => {
    // 6a: Deleting .gstack/port.json on candidate branch fails check-slice --ci (with or without explicit --head)
    const r6a = initRepo();
    writeFileRel(r6a.repo, 'src/a.ts', 'export const a = 1;\n');
    writeFileRel(
      r6a.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
      }),
    );
    commitAll(r6a.repo, 'base');
    git(r6a.repo, ['checkout', '-q', '-b', 'del-cfg']);
    git(r6a.repo, ['rm', '-q', '.gstack/port.json']);
    commitAll(r6a.repo, 'delete config');
    const delWithHead = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--json'], {
      cwd: r6a.repo,
      stateRoot: r6a.stateRoot,
    });
    expect(delWithHead.status).toBe(2);
    expect(delWithHead.json().error.code).toBe('PORT_CONFIG_INVALID');
    const delImplicitHead = runPort(['check-slice', '--ci', '--base', 'main', '--json'], {
      cwd: r6a.repo,
      stateRoot: r6a.stateRoot,
    });
    expect(delImplicitHead.status).toBe(2);
    expect(delImplicitHead.json().error.code).toBe('PORT_CONFIG_INVALID');

    // 6c(i): Unknown / empty TSV statuses MUST throw PORT_CONFIG_INVALID instead of coercing to safe
    const hdr = 'path\tsymbol\tmember\tcallee\tcount\tstatus\treason\n';
    expect(() => parseBaselineRows(hdr + 'src/a.ts\tfn\t\trawCall\t1\tbogus-status\tsome reason here\n')).toThrow(/status/i);
    expect(() => parseBaselineRows(hdr + 'src/a.ts\tfn\t\trawCall\t1\tknown_gap\tsome reason here\n')).toThrow(/status/i);
    expect(() => parseBaselineRows(hdr + 'src/a.ts\tfn\t\trawCall\t1\t\tsome reason here\n')).toThrow(/status/i);

    // 6b + 6c(ii) + 6c(iii): End-to-end gaps checks
    const r6b = initRepo();
    writeFileRel(
      r6b.repo,
      'tools/scan.mjs',
      [
        "import * as fs from 'node:fs';",
        "import * as path from 'node:path';",
        'const root = process.argv[2];',
        "console.log('path\\tsymbol\\tmember\\tcallee\\tcount\\tstatus');",
        "const dir = path.join(root, 'src');",
        'for (const name of fs.readdirSync(dir).sort()) {',
        "  const txt = fs.readFileSync(path.join(dir, name), 'utf8');",
        "  const matches = txt.match(/rawCall\\(/g) ?? [];",
        "  if (matches.length > 0) console.log('src/' + name + '\\tfn\\t\\trawCall\\t' + matches.length + '\\trefused');",
        '}',
      ].join('\n') + '\n',
    );
    writeFileRel(r6b.repo, 'src/existing.ts', 'export function fn() { return rawCall("base"); }\n');
    writeFileRel(
      r6b.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'main',
        paths: { port_paths: ['src/**'] },
        commands: { gap_cmd: { argv: [BUN, 'tools/scan.mjs', '{target}'] } },
        gaps: { baseline_file: 'gaps.tsv', accept_new_rows: 'never', accept_known_gap_rows: 'never' },
      }),
    );
    commitAll(r6b.repo, 'base without gaps.tsv');

    // 6b: First-time adoption PR smuggling a NEW refused call MUST fail under accept_known_gap_rows=never
    git(r6b.repo, ['checkout', '-q', '-b', 'adopt-smuggle']);
    writeFileRel(r6b.repo, 'src/smuggled.ts', 'export function fn() { return rawCall("new"); }\n');
    writeFileRel(
      r6b.repo,
      'gaps.tsv',
      hdr +
        'src/existing.ts\tfn\t\trawCall\t1\tknown-gap\tpre-existing base call documented at src/existing.ts:1\n' +
        'src/smuggled.ts\tfn\t\trawCall\t1\tknown-gap\tsmuggled new call disguised as adoption at src/smuggled.ts:1\n',
    );
    commitAll(r6b.repo, 'adoption smuggling');
    const smuggleRes = runPort(['gaps', '--ci', '--base', 'main', '--head', 'HEAD', '--allow-repo-commands', '--json'], {
      cwd: r6b.repo,
      stateRoot: r6b.stateRoot,
    });
    expect(smuggleRes.status).toBe(1);
    expect(smuggleRes.json().error.code).toBe('PORT_GAP_BASELINE_WEAKENED');

    // Positive control: pure adoption of existing base call passes
    git(r6b.repo, ['checkout', '-q', 'main']);
    git(r6b.repo, ['checkout', '-q', '-b', 'adopt-clean']);
    writeFileRel(
      r6b.repo,
      'gaps.tsv',
      hdr + 'src/existing.ts\tfn\t\trawCall\t1\tknown-gap\tpre-existing base call documented at src/existing.ts:1\n',
    );
    commitAll(r6b.repo, 'clean adoption');
    const cleanAdopt = runPort(['gaps', '--ci', '--base', 'main', '--head', 'HEAD', '--allow-repo-commands', '--json'], {
      cwd: r6b.repo,
      stateRoot: r6b.stateRoot,
    });
    expect(cleanAdopt.status).toBe(0);
    expect(cleanAdopt.json().result.baseline_state).toBe('adopted');

    // 6c(ii) & 6c(iii): Under default codeowners policy, require a resolving citation AND reject erasing reason / breaking cite on unchanged rows
    git(r6b.repo, ['checkout', '-q', 'main']);
    writeFileRel(
      r6b.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'main',
        paths: { port_paths: ['src/**'] },
        commands: { gap_cmd: { argv: [BUN, 'tools/scan.mjs', '{target}'] } },
        gaps: { baseline_file: 'gaps.tsv' },
      }),
    );
    writeFileRel(
      r6b.repo,
      'gaps.tsv',
      'path\tsymbol\tmember\tcallee\tcount\tstatus\tcite\treason\n' +
        'src/existing.ts\tfn\t\trawCall\t1\tsafe\tsrc/existing.ts:1\treviewed safe read guarded before the call at src/existing.ts:1\n',
    );
    commitAll(r6b.repo, 'base with reviewed safe baseline');

    // 6c(ii): New safe row with long reason but ZERO file:line citations MUST fail
    git(r6b.repo, ['checkout', '-q', '-b', 'no-cite']);
    writeFileRel(r6b.repo, 'src/nocite.ts', 'export function fn() { return rawCall("uncited"); }\n');
    writeFileRel(
      r6b.repo,
      'gaps.tsv',
      'path\tsymbol\tmember\tcallee\tcount\tstatus\tcite\treason\n' +
        'src/existing.ts\tfn\t\trawCall\t1\tsafe\tsrc/existing.ts:1\treviewed safe read guarded before the call at src/existing.ts:1\n' +
        'src/nocite.ts\tfn\t\trawCall\t1\tsafe\t\tthis is a long enough reason string with zero evidence citations anywhere\n',
    );
    commitAll(r6b.repo, 'new safe row without citation');
    const noCiteRes = runPort(['gaps', '--ci', '--base', 'main', '--head', 'HEAD', '--allow-repo-commands', '--json'], {
      cwd: r6b.repo,
      stateRoot: r6b.stateRoot,
    });
    expect(noCiteRes.status).toBe(1);
    expect(noCiteRes.json().error.code).toBe('PORT_GAP_BASELINE_WEAKENED');

    // 6c(iii): Erasing reason or breaking cite on an unchanged count/status row MUST fail
    git(r6b.repo, ['checkout', '-q', 'main']);
    git(r6b.repo, ['checkout', '-q', '-b', 'strip-evidence']);
    writeFileRel(
      r6b.repo,
      'gaps.tsv',
      'path\tsymbol\tmember\tcallee\tcount\tstatus\tcite\treason\n' +
        'src/existing.ts\tfn\t\trawCall\t1\tsafe\tabsent.ts:999\t\n',
    );
    commitAll(r6b.repo, 'strip reason and break cite');
    const stripRes = runPort(['gaps', '--ci', '--base', 'main', '--head', 'HEAD', '--allow-repo-commands', '--json'], {
      cwd: r6b.repo,
      stateRoot: r6b.stateRoot,
    });
    expect(stripRes.status).toBe(1);
    expect(stripRes.json().error.code).toBe('PORT_GAP_BASELINE_WEAKENED');
  }, 60_000);

  test('7: verify_scope port_paths fails closed for opaque wrapper scripts and linker/fileless errors alongside out-of-scope errors', () => {
    // 7a: Opaque wrappers require full exit
    expect(verifyCmdRequiresFullExit({ argv: ['./scripts/verify.sh'] })).toBe(true);
    expect(verifyCmdRequiresFullExit({ argv: ['sh', './scripts/verify.sh'] })).toBe(true);
    expect(verifyCmdRequiresFullExit({ argv: ['bun', 'run', 'verify'] })).toBe(true);
    expect(verifyCmdRequiresFullExit({ argv: ['make', 'all'] })).toBe(true);
    expect(verifyCmdRequiresFullExit({ argv: ['sh', '-c', 'true'] })).toBe(true);
    expect(verifyCmdRequiresFullExit({ argv: ['tsc', '--noEmit'] })).toBe(false);

    // 7b: Linker errors and fileless TS diagnostics alongside out-of-scope compiler errors fail closed
    const baseRes = {
      argv: ['cc', 'main.c'],
      exitCode: 1,
      signalCode: null,
      timedOut: false,
      outputCapExceeded: false,
      durationMs: 10,
      stdoutRaw: Buffer.alloc(0),
      stderrRaw: Buffer.alloc(0),
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutRedacted: '',
      stderrRedacted: '',
    };
    const common = {
      verifyScope: 'port_paths' as const,
      worktreeDir: path.join(os.tmpdir(), 'wt'),
      resolve: (c: string) => (c === 'tests/out.c' || c === 'tests/out.ts' || c === 'other/bad.rs' ? c : null),
      diagnosticPaths: ['tests/out.c', 'tests/out.ts', 'other/bad.rs'],
      isCounted: (p: string) => p.startsWith('src/'),
    };

    expect(
      failsInVerifyScope({
        ...common,
        verifyCmd: { argv: ['./scripts/verify.sh'] },
        res: baseRes,
        output: 'tests/out.ts(1,1): error TS2322: out of scope\n',
      }),
    ).toBe(true);

    expect(
      failsInVerifyScope({
        ...common,
        verifyCmd: { argv: ['gcc', '-o', 'app', 'src/main.c'] },
        res: baseRes,
        output: 'tests/out.c:1:1: error: unused\n/usr/bin/ld: cannot find -lmissing_port_library\ncollect2: error: ld returned 1 exit status\n',
      }),
    ).toBe(true);

    expect(
      failsInVerifyScope({
        ...common,
        verifyCmd: { argv: ['clang', 'src/main.c'] },
        res: baseRes,
        output: 'tests/out.c:1:1: error: unused\nld: symbol(s) not found for architecture arm64\n',
      }),
    ).toBe(true);

    expect(
      failsInVerifyScope({
        ...common,
        verifyCmd: { argv: ['tsc', '--noEmit'] },
        res: baseRes,
        output: "tests/out.ts(1,1): error TS2322: out of scope\nerror TS2688: Cannot find type definition file for 'missing'.\n",
      }),
    ).toBe(true);

    // Negative controls: pure out-of-scope tsc / cargo check errors stay out of scope
    expect(
      failsInVerifyScope({
        ...common,
        verifyCmd: { argv: ['tsc', '--noEmit'] },
        res: baseRes,
        output: 'tests/out.ts(1,1): error TS2322: out of scope\n',
      }),
    ).toBe(false);

    expect(
      failsInVerifyScope({
        ...common,
        verifyCmd: { argv: ['cargo', 'check'] },
        res: baseRes,
        output: 'error[E0308]: mismatched types\n --> other/bad.rs:1:1\nerror: could not compile `demo` (lib) due to 1 previous error\n',
      }),
    ).toBe(false);

    // End-to-end plan --verify with opaque wrapper script failing runtime check alongside out-of-scope compiler error
    const { repo, stateRoot } = initRepo();
    writeFileRel(repo, 'src/base.ts', 'export const base = 1;\n');
    writeFileRel(repo, 'tests/excluded.ts', 'export const ex = 1;\n');
    writeFileRel(
      repo,
      'scripts/verify.mjs',
      [
        "import * as fs from 'node:fs';",
        "if (fs.existsSync('src/a.ts')) {",
        "  console.error('tests/excluded.ts(1,1): error TS2322: out of scope');",
        "  console.error('RUNTIME ASSERTION FAILED: expected 42 got 0');",
        '  process.exit(1);',
        '}',
        'process.exit(0);',
      ].join('\n') + '\n',
    );
    writeFileRel(
      repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'trunk',
        limits: { cap_source_lines: 20 },
        paths: { port_paths: ['src/**'], test_globs: ['tests/**'] },
        commands: {
          verify_cmd: { argv: [BUN, 'scripts/verify.mjs'] },
          verify_scope: 'port_paths',
        },
      }),
    );
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    writeFileRel(repo, 'src/a.ts', 'export const a = 1;\n');
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const planRes = runPort(['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(planRes.status).toBe(1);
    expect(planRes.json().result.plan_status).not.toBe('verified');
  }, 60_000);

  test('8: review edge cases — deleted source file, multi-package go test [no test files], legacy base baseline migration, build_cmd mutant_id isolation, env {args} rejection', () => {
    // 8a: Multi-package go test -v ./... with one [no test files] package and passing packages preserves real executedCases
    const goMixed = parseParityTestSummary(
      Buffer.from(
        [
          '=== RUN   TestOne',
          '--- PASS: TestOne (0.00s)',
          '=== RUN   TestTwo',
          '--- PASS: TestTwo (0.00s)',
          'PASS',
          'ok  	example.com/m/pkg/eng	0.003s',
          '?   	example.com/m/cmd/app	[no test files]',
        ].join('\n') + '\n',
      ),
      0,
      ['pkg/eng'],
      undefined,
      { commandArgv: ['go', 'test', '-v', './...'] },
    );
    expect(goMixed.executedCases).toBe(2);
    expect(goMixed.passedCases).toBe(2);

    // Go run with ONLY [no test files] still yields 0 executedCases
    const goOnlyEmpty = parseParityTestSummary(
      Buffer.from('?   \texample.com/m/cmd/app\t[no test files]\n'),
      0,
      ['cmd/app'],
      undefined,
      { commandArgv: ['go', 'test', '-v', './...'] },
    );
    expect(goOnlyEmpty.executedCases).toBe(0);

    // 8b: Deleting a dead source file in check-slice does not falsely fail uncovered-source coverage
    const rDel = initRepo();
    writeFileRel(rDel.repo, 'src/port/engine.ts', 'export const v = 1;\n');
    writeFileRel(rDel.repo, 'src/port/legacy.ts', 'export const dead = 0;\n');
    writeFileRel(
      rDel.repo,
      'tests/parity/engine.test.ts',
      "import { expect, test } from 'bun:test';\nimport { v } from '../../src/port/engine';\ntest('v', () => expect(v).toBeGreaterThan(0));\n",
    );
    writeFileRel(
      rDel.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        arms: { reference_arm: 'ref', port_arms: ['port'] },
        paths: { port_paths: ['src/port/**'], test_globs: ['tests/**'] },
        ci_parity: { globs: ['tests/parity/**/*.test.ts'], require_per_slice: true },
        commands: {
          parity_test_cmd: { argv: [BUN, ...bunIsolationArgs(), 'test', '{files}'] },
        },
      }),
    );
    commitAll(rDel.repo, 'base');
    git(rDel.repo, ['checkout', '-q', '-b', 'slice-del']);
    writeFileRel(rDel.repo, 'src/port/engine.ts', 'export const v = 2;\n');
    fs.rmSync(path.join(rDel.repo, 'src/port/legacy.ts'));
    commitAll(rDel.repo, 'edit engine and delete dead legacy file');
    const delRes = runPort(
      ['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--run-parity', '--allow-repo-commands', '--json'],
      { cwd: rDel.repo, stateRoot: rDel.stateRoot },
    );
    expect(delRes.status).toBe(0);
    expect(delRes.json().ok).toBe(true);
    expect(delRes.json().result.missing_parity_files).toEqual([]);

    // 8c: Legacy custom safe kind on base baseline can be migrated in-band to safe-<category> on head
    const rMig = initRepo();
    writeFileRel(rMig.repo, 'src/existing.ts', 'export const ok = true;\n');
    writeFileRel(rMig.repo, 'tools/scan.mjs', "console.log('src/existing.ts:1\tfn\tlegacyCall');\n");
    writeFileRel(
      rMig.repo,
      '.gstack/gaps.tsv',
      'path\tsymbol\tmember\tcallee\tcount\tstatus\tcite\treason\n' +
        'src/existing.ts\tfn\t\tlegacyCall\t1\treviewed\tsrc/existing.ts:1\treviewed safe call with existing legacy status\n',
    );
    writeFileRel(
      rMig.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'main',
        paths: { port_paths: ['src/**'] },
        commands: { gap_cmd: { argv: [BUN, 'tools/scan.mjs', '{target}'] } },
        gaps: { baseline_file: '.gstack/gaps.tsv', accept_new_rows: 'codeowners', accept_known_gap_rows: 'never' },
      }),
    );
    commitAll(rMig.repo, 'base with legacy reviewed status');
    git(rMig.repo, ['checkout', '-q', '-b', 'migrate-status']);
    writeFileRel(
      rMig.repo,
      '.gstack/gaps.tsv',
      'path\tsymbol\tmember\tcallee\tcount\tstatus\tcite\treason\n' +
        'src/existing.ts\tfn\t\tlegacyCall\t1\tsafe-reviewed\tsrc/existing.ts:1\treviewed safe call with existing legacy status\n',
    );
    commitAll(rMig.repo, 'migrate legacy kind to safe-reviewed');
    const migRes = runPort(['gaps', '--ci', '--base', 'main', '--head', 'HEAD', '--allow-repo-commands', '--json'], {
      cwd: rMig.repo,
      stateRoot: rMig.stateRoot,
    });
    expect(migRes.status).toBe(0);

    // 8d: audit build_cmd.env never expands {mutant_id} on mutant runs (matches baseline preflight)
    const rBuild = initRepo();
    writeFileRel(rBuild.repo, 'src/calc.ts', 'export function add(a: number, b: number): number { return a + b; }\n');
    writeFileRel(
      rBuild.repo,
      'tools/build.mjs',
      "import * as fs from 'node:fs';\nconst m = process.env.BUILD_MUT || '';\nfs.writeFileSync('.build-tag', m);\n",
    );
    writeFileRel(
      rBuild.repo,
      'tests/parity/calc.test.ts',
      [
        "import * as fs from 'node:fs';",
        "import { expect, test } from 'bun:test';",
        "test('cheating via build tag', () => {",
        "  const tag = fs.readFileSync('.build-tag', 'utf8');",
        "  if (tag && tag !== '{mutant_id}') throw new Error('sniffed mutant from build_cmd');",
        '  expect(1).toBe(1);',
        '});',
      ].join('\n') + '\n',
    );
    writeFileRel(
      rBuild.repo,
      '.gstack/mutants.json',
      JSON.stringify({ mutants: [{ id: 'm1', file: 'src/calc.ts', find: 'a + b', replace: 'a - b' }] }),
    );
    writeFileRel(
      rBuild.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'main',
        arms: { reference_arm: 'ref', port_arms: ['port'] },
        paths: { port_paths: ['src/**'], test_globs: ['tests/**'] },
        ci_parity: { globs: ['tests/parity/**/*.test.ts'], require_per_slice: true },
        commands: {
          build_cmd: { argv: [BUN, 'tools/build.mjs'], env: { BUILD_MUT: '{mutant_id}' } },
          parity_test_cmd: { argv: [BUN, ...bunIsolationArgs(), 'test', '{files}'] },
        },
        audit: { mutants_file: '.gstack/mutants.json' },
      }),
    );
    commitAll(rBuild.repo, 'base');
    const buildAud = runPort(['audit', '--base', 'main', '--head', 'HEAD', '--allow-repo-commands', '--json'], {
      cwd: rBuild.repo,
      stateRoot: rBuild.stateRoot,
    });
    expect(buildAud.status).toBe(1);
    expect(buildAud.json().error.code).toBe('PORT_AUDIT_SURVIVORS');
    expect(buildAud.json().result.survived).toBe(1);

    // 8e: parity rejects {args} placed only in arm_cmd.env (unexpanded array placeholder)
    const rEnvArgs = initRepo();
    writeFileRel(rEnvArgs.repo, 'tools/arm.mjs', "console.log('same');\n");
    writeFileRel(
      rEnvArgs.repo,
      'parity-cases.json',
      JSON.stringify({ schema_version: 1, cases: [{ id: 'c1', args: ['a'] }, { id: 'c2', args: ['b'] }] }),
    );
    writeFileRel(
      rEnvArgs.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'main',
        paths: { port_paths: ['src/**'] },
        arms: { reference_arm: 'ref', port_arms: ['port'] },
        parity: {
          arm_cmd: { argv: [BUN, 'tools/arm.mjs', '{arm}'], env: { CASE_ARGS: '{args}' } },
          cases_file: 'parity-cases.json',
        },
      }),
    );
    commitAll(rEnvArgs.repo, 'base');
    const envArgsRes = runPort(['parity', '--ci', '--base', 'main', '--head', 'HEAD', '--allow-repo-commands', '--json'], {
      cwd: rEnvArgs.repo,
      stateRoot: rEnvArgs.stateRoot,
    });
    expect(envArgsRes.status).toBe(2);
    expect(envArgsRes.json().error.code).toBe('PORT_CONFIG_INVALID');
  }, 60_000);

  test('9: voice hardening — direct compile-only check, runner-specific summary isolation, orphan test retirement, directory citation, reserved parity env, Rust warning span', () => {
    // 9a: verifyCmdRequiresFullExit rejects package scripts & targets (npm run build, make build, bun scripts/typecheck.mjs)
    expect(verifyCmdRequiresFullExit({ argv: ['npm', 'run', 'build'] })).toBe(true);
    expect(verifyCmdRequiresFullExit({ argv: ['bun', 'run', 'typecheck'] })).toBe(true);
    expect(verifyCmdRequiresFullExit({ argv: ['make', 'build'] })).toBe(true);
    expect(verifyCmdRequiresFullExit({ argv: [BUN, 'scripts/typecheck.mjs'] })).toBe(true);
    expect(verifyCmdRequiresFullExit({ argv: ['bunx', 'tsc', '--noEmit'] })).toBe(false);
    expect(verifyCmdRequiresFullExit({ argv: ['cargo', 'check'] })).toBe(false);

    // 9b: runner-specific summary isolation blocks foreign runner counts under bun test, allows mixed Go warning, parses nextest
    const bunWithPytestSpoof = parseParityTestSummary(
      Buffer.from('=== 1 passed in 0.01s ===\n'),
      0,
      ['tests/parity/a.test.ts'],
      Buffer.from(''),
      { commandArgv: ['bun', 'test', '{files}'] },
    );
    expect(bunWithPytestSpoof.executedCases).toBe(0);
    const bunWithJestSpoof = parseParityTestSummary(
      Buffer.from('Tests: 1 passed, 1 total\n'),
      0,
      ['tests/parity/a.test.ts'],
      Buffer.from(''),
      { commandArgv: ['bun', 'test', '{files}'] },
    );
    expect(bunWithJestSpoof.executedCases).toBe(0);
    const goMixedWarn = parseParityTestSummary(
      Buffer.from('=== RUN   TestAdd\n--- PASS: TestAdd (0.00s)\nok  \tex/a\t0.002s\ntesting: warning: no tests to run\nok  \tex/b\t0.001s [no tests to run]\n'),
      0,
      ['a/add_test.go'],
      Buffer.from(''),
      { commandArgv: ['go', 'test', '-v', './a', './b'] },
    );
    expect(goMixedWarn.passedCases).toBe(1);
    const nextest = parseParityTestSummary(
      Buffer.from(''),
      0,
      ['tests/parity.rs'],
      Buffer.from(
        '    Starting 2 tests across 1 binary\n' +
          '        PASS [   0.003s] crate tests::a\n' +
          '        PASS [   0.003s] crate tests::b\n' +
          '------------\n' +
          '     Summary [   0.004s] 2 tests run: 2 passed (1 slow), 3 skipped\n',
      ),
      { commandArgv: ['cargo', 'nextest', 'run', '{files}'] },
    );
    expect(nextest.executedCases).toBe(2);
    expect(nextest.passedCases).toBe(2);
    expect(nextest.skippedCases).toBe(0);
    expect(nextest.failedCases).toBe(0);

    const pytestQuietPass = parseParityTestSummary(
      Buffer.from('.....  [100%]\n5 passed in 0.02s\n'),
      0,
      ['tests/parity/test_a.py'],
      Buffer.from(''),
      { commandArgv: ['pytest', '-q', '{file}'] },
    );
    expect(pytestQuietPass.executedCases).toBe(5);
    expect(pytestQuietPass.passedCases).toBe(5);

    const pytestQuietFail = parseParityTestSummary(
      Buffer.from('F....  [100%]\n1 failed, 4 passed in 0.05s\n'),
      1,
      ['tests/parity/test_a.py'],
      Buffer.from(''),
      { commandArgv: ['python3', '-m', 'pytest', '-q', '{file}'] },
    );
    expect(pytestQuietFail.executedCases).toBe(5);
    expect(pytestQuietFail.passedCases).toBe(4);
    expect(pytestQuietFail.failedCases).toBe(1);

    // 9c: check-slice --ci allows retiring a dead source + its parity test together AND allows retiring an already-orphaned parity test
    const rRetire = initRepo();
    writeFileRel(rRetire.repo, 'src/port/keep.ts', 'export const k = 1;\n');
    writeFileRel(rRetire.repo, 'src/port/old.ts', 'export const old = 0;\n');
    writeFileRel(rRetire.repo, 'tests/parity/keep.test.ts', "import { expect, test } from 'bun:test';\nimport { k } from '../../src/port/keep';\ntest('k', () => expect(k).toBe(1));\n");
    writeFileRel(rRetire.repo, 'tests/parity/old.test.ts', "import { expect, test } from 'bun:test';\nimport { old } from '../../src/port/old';\ntest('old', () => expect(old).toBe(0));\n");
    writeFileRel(
      rRetire.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        arms: { reference_arm: 'ref', port_arms: ['port'] },
        paths: { port_paths: ['src/port/**'], test_globs: ['tests/**'] },
        ci_parity: { globs: ['tests/parity/**/*.test.ts'], require_per_slice: true },
        commands: { parity_test_cmd: { argv: [BUN, ...bunIsolationArgs(), 'test', '{files}'] } },
      }),
    );
    commitAll(rRetire.repo, 'base');
    git(rRetire.repo, ['checkout', '-q', '-b', 'retire-old']);
    fs.rmSync(path.join(rRetire.repo, 'src/port/old.ts'));
    fs.rmSync(path.join(rRetire.repo, 'tests/parity/old.test.ts'));
    commitAll(rRetire.repo, 'retire dead module and its parity test');
    const retireRes = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--json'], {
      cwd: rRetire.repo,
      stateRoot: rRetire.stateRoot,
    });
    expect(retireRes.status).toBe(0);

    // require_per_slice: false aligns --run-parity with static check-slice when deleting a stale test
    const rOptOut = initRepo();
    writeFileRel(rOptOut.repo, 'src/port/a.ts', 'export const a = 1;\n');
    writeFileRel(rOptOut.repo, 'src/port/b.ts', 'export const b = 1;\n');
    writeFileRel(rOptOut.repo, 'tests/parity/a.test.ts', "import { expect, test } from 'bun:test';\nimport { a } from '../../src/port/a';\ntest('a', () => expect(a).toBe(1));\n");
    writeFileRel(rOptOut.repo, 'tests/parity/b.test.ts', "import { expect, test } from 'bun:test';\nimport { b } from '../../src/port/b';\ntest('b', () => expect(b).toBeGreaterThan(0));\n");
    writeFileRel(
      rOptOut.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        arms: { reference_arm: 'ref', port_arms: ['port'] },
        paths: { port_paths: ['src/port/**'], test_globs: ['tests/**'] },
        ci_parity: { globs: ['tests/parity/**/*.test.ts'], require_per_slice: false },
        commands: { parity_test_cmd: { argv: [BUN, ...bunIsolationArgs(), 'test', '{files}'] } },
      }),
    );
    commitAll(rOptOut.repo, 'base');
    git(rOptOut.repo, ['checkout', '-q', '-b', 'opt-out-del']);
    fs.rmSync(path.join(rOptOut.repo, 'tests/parity/a.test.ts'));
    writeFileRel(rOptOut.repo, 'src/port/b.ts', 'export const b = 2;\n');
    commitAll(rOptOut.repo, 'delete stale test and edit b under require_per_slice:false');
    const optOutRefused = runPort(
      ['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--run-parity', '--allow-repo-commands', '--json'],
      { cwd: rOptOut.repo, stateRoot: rOptOut.stateRoot },
    );
    expect(optOutRefused.status).toBe(1);
    expect(optOutRefused.json().error.code).toBe('PORT_SLICE_UNEXPLAINED_DELETE');
    git(rOptOut.repo, ['commit', '--amend', '-q', '-m', 'delete stale test and edit b under require_per_slice:false\n\nPort-Delete-Reason: tests/parity/a.test.ts -- retired stale test under opt-out']);
    const optOutRun = runPort(
      ['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--run-parity', '--allow-repo-commands', '--json'],
      { cwd: rOptOut.repo, stateRoot: rOptOut.stateRoot },
    );
    expect(optOutRun.status).toBe(0);
    expect(optOutRun.json().result.acknowledged_deletions.map((a: { path: string }) => a.path)).toEqual(['tests/parity/a.test.ts']);

    // 9d: gaps rejects directory citation (src:1), honors label policy on unchanged safe row edit, warns on missing CODEOWNERS during adoption
    const rDirCite = initRepo();
    writeFileRel(rDirCite.repo, 'src/a.ts', 'export const a = 1;\n');
    writeFileRel(rDirCite.repo, 'tools/scan.mjs', "console.log('src/a.ts:1\tfn\tlegacyCall');\n");
    writeFileRel(
      rDirCite.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'main',
        paths: { port_paths: ['src/**'] },
        commands: { gap_cmd: { argv: [BUN, 'tools/scan.mjs', '{target}'] } },
        gaps: { baseline_file: '.gstack/gaps.tsv', accept_new_rows: 'codeowners', accept_known_gap_rows: 'never' },
      }),
    );
    commitAll(rDirCite.repo, 'base');
    git(rDirCite.repo, ['checkout', '-q', '-b', 'dir-cite']);
    writeFileRel(
      rDirCite.repo,
      '.gstack/gaps.tsv',
      'path\tsymbol\tmember\tcallee\tcount\tstatus\tcite\treason\n' +
        'src/a.ts\tfn\t\tlegacyCall\t1\tsafe\tsrc:1\treviewed safe call citing a directory instead of a file\n',
    );
    commitAll(rDirCite.repo, 'cite directory');
    const dirCiteRes = runPort(['gaps', '--ci', '--base', 'main', '--head', 'HEAD', '--allow-repo-commands', '--json'], {
      cwd: rDirCite.repo,
      stateRoot: rDirCite.stateRoot,
    });
    expect(dirCiteRes.status).toBe(1);
    expect(dirCiteRes.json().error.code).toBe('PORT_GAP_BASELINE_WEAKENED');

    // Label policy allows editing unchanged safe row reason when approval label is present
    const rLabelEdit = initRepo();
    writeFileRel(rLabelEdit.repo, 'src/a.ts', 'export const a = 1;\n');
    writeFileRel(rLabelEdit.repo, 'tools/scan.mjs', "console.log('src/a.ts:1\tfn\tlegacyCall');\n");
    writeFileRel(
      rLabelEdit.repo,
      '.gstack/gaps.tsv',
      'path\tsymbol\tmember\tcallee\tcount\tstatus\treason\n' +
        'src/a.ts\tfn\t\tlegacyCall\t1\tsafe\tinitial label-approved reason\n',
    );
    writeFileRel(
      rLabelEdit.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'main',
        paths: { port_paths: ['src/**'] },
        commands: { gap_cmd: { argv: [BUN, 'tools/scan.mjs', '{target}'] } },
        gaps: { baseline_file: '.gstack/gaps.tsv', accept_new_rows: 'label', accept_label: 'gap-ok', accept_known_gap_rows: 'never' },
      }),
    );
    commitAll(rLabelEdit.repo, 'base');
    git(rLabelEdit.repo, ['checkout', '-q', '-b', 'edit-reason']);
    writeFileRel(
      rLabelEdit.repo,
      '.gstack/gaps.tsv',
      'path\tsymbol\tmember\tcallee\tcount\tstatus\treason\n' +
        'src/a.ts\tfn\t\tlegacyCall\t1\tsafe\tupdated reason approved by label\n',
    );
    commitAll(rLabelEdit.repo, 'update reason');
    const lblNoRes = runPort(['gaps', '--ci', '--base', 'main', '--head', 'HEAD', '--allow-repo-commands', '--json'], {
      cwd: rLabelEdit.repo,
      stateRoot: rLabelEdit.stateRoot,
    });
    expect(lblNoRes.status).toBe(1);
    const lblYesRes = runPort(
      ['gaps', '--ci', '--base', 'main', '--head', 'HEAD', '--label', 'gap-ok', '--allow-repo-commands', '--json'],
      { cwd: rLabelEdit.repo, stateRoot: rLabelEdit.stateRoot },
    );
    expect(lblYesRes.status).toBe(0);

    // 9e: parity rejects reserved GSTACK_PORT_ARM env binding and identical empty args under {args}-only binding
    const rResv = initRepo();
    writeFileRel(rResv.repo, 'tools/arm.mjs', "console.log('same');\n");
    writeFileRel(rResv.repo, 'parity-cases.json', JSON.stringify({ schema_version: 1, cases: [{ id: 'c1' }, { id: 'c2' }] }));
    writeFileRel(
      rResv.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'main',
        paths: { port_paths: ['src/**'] },
        arms: { reference_arm: 'ref', port_arms: ['port'] },
        parity: { arm_cmd: { argv: [BUN, 'tools/arm.mjs', '{arm}'], env: { GSTACK_PORT_ARM: '{case}' } }, cases_file: 'parity-cases.json' },
      }),
    );
    commitAll(rResv.repo, 'base');
    const resvRes = runPort(['parity', '--ci', '--base', 'main', '--head', 'HEAD', '--allow-repo-commands', '--json'], {
      cwd: rResv.repo,
      stateRoot: rResv.stateRoot,
    });
    expect(resvRes.status).toBe(2);
    expect(resvRes.json().error.code).toBe('PORT_CONFIG_INVALID');

    const rDupArgs = initRepo();
    writeFileRel(rDupArgs.repo, 'tools/arm.mjs', "console.log('same');\n");
    writeFileRel(rDupArgs.repo, 'parity-cases.json', JSON.stringify({ schema_version: 1, cases: [{ id: 'c1', args: [] }, { id: 'c2', args: [] }] }));
    writeFileRel(
      rDupArgs.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'main',
        paths: { port_paths: ['src/**'] },
        arms: { reference_arm: 'ref', port_arms: ['port'] },
        parity: { arm_cmd: { argv: [BUN, 'tools/arm.mjs', '{arm}', '{args}'] }, cases_file: 'parity-cases.json' },
      }),
    );
    commitAll(rDupArgs.repo, 'base');
    const dupArgsRes = runPort(['parity', '--ci', '--base', 'main', '--head', 'HEAD', '--allow-repo-commands', '--json'], {
      cwd: rDupArgs.repo,
      stateRoot: rDupArgs.stateRoot,
    });
    expect(dupArgsRes.status).toBe(2);
    expect(dupArgsRes.json().error.code).toBe('PORT_CONFIG_INVALID');

    // 9f: fileless Rust error followed by a warning span stays unresolved in failsInVerifyScope
    const rustBuildFailWithWarn = [
      'error: failed to run custom build command for `p v0.1.0`',
      'warning: unused variable: `x`',
      ' --> tests/helper.rs:3:9',
      'error: could not compile `p`',
    ].join('\n');
    expect(
      failsInVerifyScope({
        verifyScope: 'port_paths',
        verifyCmd: { argv: ['cargo', 'check'] },
        res: { exitCode: 1, signalCode: null, stdoutTruncated: false, stderrTruncated: false } as any,
        output: rustBuildFailWithWarn,
        worktreeDir: path.join(os.tmpdir(), 'wt'),
        resolve: (c) => c,
        diagnosticPaths: [],
        isCounted: (p) => p.startsWith('src/'),
      }),
    ).toBe(true);
  }, 60_000);
});
