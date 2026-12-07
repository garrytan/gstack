import { afterEach, describe, expect, test } from 'bun:test';
import { applyPatch } from 'diff';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs, emptyBunConfig } from '../lib/bun-isolation';
import { validateMutantSpecs } from '../lib/port/audit-catalog';
import {
  REDACTED_WITHHELD,
  assertAdapterSucceeded,
  enforceBunIsolation,
  readStreamBounded,
  redactCompleteOutput,
  runAdapterCommand,
} from '../lib/port/exec';
import {
  decodeGitPathBytes,
  encodeGitPathBytes,
  diffNumstatAndRaw,
  globMatch,
  listTreeEntries,
  runGitBuffer,
} from '../lib/port/git';
import { captureWorktreeIdentity, restoreMutantTargetSafe } from '../lib/port/hard-audit';
import { readBlobsBatchChunked } from '../lib/port/hard-git';
import {
  boundSourceLines,
  classifyTsSymbolImportEdge,
  collectReceiversForSymbol,
  extractTsNamedImports,
  importerReferencesAnyMember,
} from '../lib/port/name-deps-match';
import { parseParityTestSummary } from '../lib/port/parity-summary';
import { enforceTestImportOrder } from '../lib/port/test-order';
import type { FloatingTestMeta } from '../lib/port/test-attach';
import type { SliceSpec } from '../lib/port/types';
import { spawnSync } from '../lib/spawn-sync';

const ROOT = path.resolve(import.meta.dir, '..');
const PORT_BIN = path.join(ROOT, 'bin', 'gstack-port');
const tempDirs: string[] = [];

function makeTempDir(prefix = 'gstack-port-hard-'): string {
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

function git(cwd: string, args: string[], extraEnv?: Record<string, string>): string {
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
      ...extraEnv,
    },
  });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${r.status}): ${r.stderr}\n${r.stdout}`);
  }
  return r.stdout.trim();
}

function writeFileRel(repo: string, rel: string, content: string | Buffer): void {
  const full = path.join(repo, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function commitAll(repo: string, msg: string, dateIso?: string): string {
  git(repo, ['add', '-A']);
  const env = dateIso ? { GIT_AUTHOR_DATE: dateIso, GIT_COMMITTER_DATE: dateIso } : undefined;
  git(repo, ['commit', '-q', '--allow-empty', '-m', msg], env);
  return git(repo, ['rev-parse', 'HEAD']);
}

function runPort(
  args: string[],
  opts: { cwd: string; stateRoot: string; env?: Record<string, string | undefined>; timeout?: number },
): { status: number | null; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.CI;
  delete env.GITHUB_ACTIONS;
  delete env.GITHUB_BASE_REF;
  delete env.GITHUB_EVENT_NAME;
  delete env.GSTACK_PORT_CI_EVENT;
  delete env.GSTACK_PORT_FORCE_LEGACY_BINARY;
  env.GSTACK_STATE_ROOT = opts.stateRoot;
  env.GSTACK_HOME = opts.stateRoot;
  env.GIT_AUTHOR_NAME = 'Port Test';
  env.GIT_AUTHOR_EMAIL = 'port-test@example.com';
  env.GIT_COMMITTER_NAME = 'Port Test';
  env.GIT_COMMITTER_EMAIL = 'port-test@example.com';
  if (opts.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  const r = spawnSync(process.execPath, [...bunIsolationArgs(), PORT_BIN, ...args], {
    cwd: opts.cwd,
    encoding: 'utf8',
    timeout: opts.timeout ?? 60_000,
    env,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function initRepo(extraInitArgs: string[] = []): { repo: string; stateRoot: string } {
  const repo = makeTempDir('gstack-port-hrepo-');
  const stateRoot = makeTempDir('gstack-port-hstate-');
  git(repo, ['init', '-q', ...extraInitArgs, '-b', 'main']);
  writeFileRel(repo, 'README.md', '# sample\n');
  commitAll(repo, 'init', '2026-12-04T00:00:00Z');
  return { repo, stateRoot };
}

describe('port CLI hardening', () => {
  test('1: enforceTestImportOrder recomputes parity_files and depends_on_slices when moving a test later', () => {
    const { repo } = initRepo();
    git(repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(repo, 'src/alpha.ts', 'export const alpha = 1;\n');
    writeFileRel(repo, 'src/beta.ts', 'export const beta = 2;\n');
    writeFileRel(
      repo,
      'tests/alpha.test.ts',
      "import { alpha } from '../src/alpha';\nimport { beta } from '../src/beta';\nexport const total = alpha + beta;\n",
    );
    commitAll(repo, 'add alpha, beta, and test');
    const trunkSha = git(repo, ['rev-parse', 'HEAD']);
    const baseSha = git(repo, ['rev-parse', 'main']);
    const trunkTree = listTreeEntries(repo, trunkSha);
    const diffEntries = diffNumstatAndRaw(repo, baseSha, trunkSha);
    const mkSlice = (index: number, member: string, files: string[], parity_files: string[], depends_on_slices: string[], excluded_lines = 0): SliceSpec => ({
      index, id: `slice-0${index}`, members: [member], files, deleted_files: [], source_lines: 1, excluded_lines,
      strict: false, strict_reasons: [], depends_on_slices, parity_files, cut_mode: 'base_ancestor_of_trunk', cut_commands: [],
    });
    const slices: SliceSpec[] = [
      mkSlice(1, 'alpha', ['src/alpha.ts', 'tests/alpha.test.ts'], ['tests/alpha.test.ts'], [], 3),
      mkSlice(2, 'beta', ['src/beta.ts'], [], []),
      mkSlice(3, 'gamma', ['README.md'], ['tests/alpha.test.ts'], ['slice-01']),
    ];
    const floatingTests = new Map<string, FloatingTestMeta>([
      ['tests/alpha.test.ts', { path: 'tests/alpha.test.ts', status: 'A', lines: 3 }],
    ]);

    enforceTestImportOrder({
      repoRoot: repo,
      slices,
      floatingTests,
      diffEntries,
      trunkTree,
      buildCut: (p) => p,
    });

    expect(slices[0]!.files).toEqual(['src/alpha.ts']);
    expect(slices[0]!.parity_files).toEqual([]);
    expect(slices[1]!.files).toEqual(['src/beta.ts', 'tests/alpha.test.ts']);
    expect(slices[1]!.parity_files).toEqual(['tests/alpha.test.ts']);
    expect(slices[1]!.depends_on_slices).toContain('slice-01');
    expect(slices[2]!.depends_on_slices).toContain('slice-02');
  });

  test('2: enforceBunIsolation ignores downstream tool -c/--config flags and keeps --config isolation', () => {
    const emptyCfg = `--config=${emptyBunConfig()}`;
    const runToolSpec = { argv: ['bun', 'run', 'tool', '-c', 'x'] };
    expect(enforceBunIsolation(runToolSpec.argv, runToolSpec, 'base')).toEqual([
      'bun', '--no-env-file', emptyCfg, 'run', 'tool', '-c', 'x',
    ]);
    expect(enforceBunIsolation(runToolSpec.argv, runToolSpec, 'candidate')).toEqual([
      'bun', '--no-env-file', emptyCfg, 'run', 'tool', '-c', 'x',
    ]);

    const directScriptSpec = { argv: ['bun', 'scripts/tool.ts', '--config', 'tool.json'] };
    expect(enforceBunIsolation(directScriptSpec.argv, directScriptSpec, 'base')).toEqual([
      'bun', '--no-env-file', emptyCfg, 'scripts/tool.ts', '--config', 'tool.json',
    ]);

    const basePreFlagSpec = { argv: ['bun', '--cwd', '/tmp', '-c', 'base.toml', 'run', 'tool', '-c', 'x'] };
    expect(enforceBunIsolation(basePreFlagSpec.argv, basePreFlagSpec, 'base')).toEqual([
      'bun', '--no-env-file', '--cwd', '/tmp', '-c', 'base.toml', 'run', 'tool', '-c', 'x',
    ]);

    const runMidFlagSpec = { argv: ['bun', 'run', '-c', 'evil.toml', 'tool', '-c', 'x'] };
    expect(enforceBunIsolation(runMidFlagSpec.argv, runMidFlagSpec, 'base')).toEqual([
      'bun', '--no-env-file', emptyCfg, 'run', 'tool', '-c', 'x',
    ]);
  });

  test('3 & 4: timeout SIGTERM->SIGKILL reports PORT_ADAPTER_TIMEOUT and stream error never leaks partial bytes', async () => {
    const dir = makeTempDir('gstack-port-timeout-');
    const res = await runAdapterCommand({
      name: 'commands.ignore_sigterm',
      spec: {
        argv: ['bun', '-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
        timeout_ms: 150,
      },
      cwd: dir,
      allowRepoCommands: true,
      configProvenance: 'base',
      skipCiEventCheck: true,
    });
    expect(res.timedOut).toBe(true);
    expect(res.outputCapExceeded).toBe(false);
    let caughtCode = '';
    try {
      assertAdapterSucceeded('commands.ignore_sigterm', res, 16 * 1024 * 1024);
    } catch (err) {
      caughtCode = (err as { code?: string }).code ?? '';
    }
    expect(caughtCode).toBe('PORT_ADAPTER_TIMEOUT');

    const leaked = ['ghp', 'A1b2'.repeat(9)].join('_');
    let pushed = false;
    const brokenStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!pushed) {
          pushed = true;
          controller.enqueue(new TextEncoder().encode(`partial ${leaked}\n`));
        } else {
          controller.error(new Error('pipe broken mid-stream'));
        }
      },
    });
    const cap = await readStreamBounded(brokenStream, 64 * 1024, () => {});
    expect(cap.truncated).toBe(true);
    expect(cap.exceeded).toBe(false);
    expect(cap.buf.length).toBe(0);
    expect(redactCompleteOutput(cap.buf, cap.truncated)).toBe(REDACTED_WITHHELD);
  }, 15_000);

  test('5: restoreMutantTargetSafe refuses escaping ancestor symlink, target symlink, and target hardlink', () => {
    const wt = makeTempDir('gstack-port-wt-');
    const outside = makeTempDir('gstack-port-outside-');
    const victim = path.join(outside, 'alpha.ts');
    fs.writeFileSync(victim, 'OUTSIDE_ORIGINAL\n');

    const expectUnsafeRestore = (mutantId: string) => {
      let code = '';
      try {
        restoreMutantTargetSafe({
          worktreeDir: wt, relFile: 'src/alpha.ts', origBytes: Buffer.from('OVERWRITTEN\n'),
          minMtimeMs: Date.now(), mutantId, safeFile: 'src/alpha.ts',
        });
      } catch (err) {
        code = (err as { code?: string }).code ?? '';
      }
      expect(code).toBe('PORT_UNSAFE_PATH');
      expect(fs.readFileSync(victim, 'utf8')).toBe('OUTSIDE_ORIGINAL\n');
    };
    fs.symlinkSync(outside, path.join(wt, 'src'), 'dir');
    expectUnsafeRestore('m1');
    fs.unlinkSync(path.join(wt, 'src'));
    fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
    fs.linkSync(victim, path.join(wt, 'src', 'alpha.ts'));
    expectUnsafeRestore('m2');
    fs.unlinkSync(path.join(wt, 'src', 'alpha.ts'));
    fs.symlinkSync(victim, path.join(wt, 'src', 'alpha.ts'), 'file');
    expectUnsafeRestore('m3');

    // Worktree root itself replaced with a symlink to an outside directory
    const wtRoot = makeTempDir('gstack-port-wt-root-');
    const innerWt = path.join(wtRoot, 'wt');
    fs.mkdirSync(path.join(innerWt, 'src'), { recursive: true });
    const wtId = captureWorktreeIdentity(innerWt);
    const outsideTree = makeTempDir('gstack-port-outside-tree-');
    fs.mkdirSync(path.join(outsideTree, 'src'), { recursive: true });
    const outsideFile = path.join(outsideTree, 'src', 'alpha.ts');
    fs.writeFileSync(outsideFile, 'OUTSIDE_TREE_ORIGINAL\n');
    fs.rmSync(innerWt, { recursive: true, force: true });
    fs.symlinkSync(outsideTree, innerWt, 'dir');
    let rootCode = '';
    try {
      restoreMutantTargetSafe({
        worktreeDir: innerWt, expectedWorktree: wtId, relFile: 'src/alpha.ts',
        origBytes: Buffer.from('OVERWRITTEN\n'), minMtimeMs: Date.now(), mutantId: 'm4', safeFile: 'src/alpha.ts',
      });
    } catch (err) {
      rootCode = (err as { code?: string }).code ?? '';
    }
    expect(rootCode).toBe('PORT_UNSAFE_PATH');
    expect(fs.readFileSync(outsideFile, 'utf8')).toBe('OUTSIDE_TREE_ORIGINAL\n');

    // End-to-end audit refuses restore when parity_test_cmd swaps target with a hardlink
    const e2e = initRepo();
    writeFileRel(e2e.repo, 'src/alpha.ts', 'export const v = 1;\n');
    writeFileRel(e2e.repo, 'tests/alpha.test.ts', 'export const ok = true;\n');
    writeFileRel(e2e.repo, '.gstack/mutants.json', JSON.stringify({
      mutants: [{ id: 'm-link', file: 'src/alpha.ts', find: 'v = 1;', replace: 'v = 2;' }],
    }));
    const swapScript = [
      'const fs = require("fs");',
      'const s = fs.readFileSync("src/alpha.ts", "utf8");',
      'if (s.includes("v = 2;")) { fs.unlinkSync("src/alpha.ts"); fs.linkSync(' + JSON.stringify(victim) + ', "src/alpha.ts"); console.error("FAIL tests/alpha.test.ts"); console.log("0 pass" + String.fromCharCode(10) + "1 fail"); process.exit(1); }',
      'console.log(JSON.stringify({ files_executed: ["tests/alpha.test.ts"], executed_cases: 1, passed_cases: 1, skipped_cases: 0, failed_cases: 0 }));',
    ].join(' ');
    writeFileRel(e2e.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'main',
      paths: { port_paths: ['src/**'] },
      ci_parity: { globs: ['tests/*.test.ts'] },
      audit: { mutants_file: '.gstack/mutants.json' },
      commands: { parity_test_cmd: { argv: ['bun', '-e', swapScript] } },
    }));
    commitAll(e2e.repo, 'hardlink swap audit');
    const e2eRes = runPort(['audit', '--allow-repo-commands', '--json'], { cwd: e2e.repo, stateRoot: e2e.stateRoot });
    expect(e2eRes.status).toBe(2);
    expect(JSON.parse(e2eRes.stdout).error.code).toBe('PORT_UNSAFE_PATH');
    expect(fs.readFileSync(victim, 'utf8')).toBe('OUTSIDE_ORIGINAL\n');

    // Never pass O_TRUNC to openSync before fstatSync verifies st.nlink === 1; use fd-based futimesSync
    const hardAuditSrc = fs.readFileSync(path.join(ROOT, 'lib/port/hard-audit.ts'), 'utf8');
    expect(hardAuditSrc).not.toContain('O_TRUNC');
    expect(hardAuditSrc).toContain('ftruncateSync');
    expect(hardAuditSrc).toContain('futimesSync');
  }, 30_000);

  test('6, 7, 8, 9, 10: audit incomplete classifications, missing parity preflight, resume order, setup persistence, and filename redaction', () => {
    const { repo, stateRoot } = initRepo();
    writeFileRel(repo, 'src/alpha.ts', 'export const a = 1;\nexport const b = 2;\n');
    writeFileRel(repo, 'tests/alpha.test.ts', 'export const ok = true;\n');
    writeFileRel(repo, '.gstack/mutants.json', JSON.stringify({
      mutants: [
        { id: 'm1', file: 'src/alpha.ts', find: 'a = 1;', replace: 'a = 9;' },
        { id: 'm2', file: 'src/alpha.ts', find: 'b = 2;', replace: 'b = 8;' },
      ],
    }));
    const parityScript = [
      'const fs = require("fs");',
      'if (!fs.existsSync("setup-unignored.txt")) { console.error("missing setup artifact"); process.exit(1); }',
      'const src = fs.readFileSync("src/alpha.ts", "utf8");',
      'const mode = process.env.TEST_MODE || "normal";',
      'if (src.includes("a = 9;") || src.includes("b = 8;")) {',
      '  if (mode === "malformed_json") { console.log(JSON.stringify({ passed: "bad" })); process.exit(1); }',
      '  if (mode === "zero_exit0") { console.log(JSON.stringify({ executed: 0, passed: 0, failed: 0, skipped: 0 })); process.exit(0); }',
      '  if (mode === "pytest_exit5") { console.log("collected 0 items" + String.fromCharCode(10) + "=== no tests ran in 0.01s ==="); process.exit(5); }',
      '  console.error("FAIL tests/alpha.test.ts"); console.log("0 pass" + String.fromCharCode(10) + "1 fail"); process.exit(1);',
      '}',
      'console.log(JSON.stringify({ files_executed: ["tests/alpha.test.ts"], executed_cases: 1, passed_cases: 1, skipped_cases: 0, failed_cases: 0 }));',
    ].join(' ');
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'main',
      paths: { port_paths: ['src/**'] },
      ci_parity: { globs: ['tests/*.test.ts'] },
      audit: { mutants_file: '.gstack/mutants.json' },
      commands: {
        setup_cmd: { argv: ['bun', '-e', 'require("fs").writeFileSync("setup-unignored.txt", "ok")'] },
        parity_test_cmd: { argv: ['bun', '-e', parityScript] },
        env_passthrough: ['TEST_MODE'],
      },
    }));
    commitAll(repo, 'audit fixture');

    // Item 9 + Item 8 baseline: setup_cmd unignored file persists across both mutants
    const okRun = runPort(['audit', '--order', 'forward', '--allow-repo-commands', '--json'], { cwd: repo, stateRoot });
    expect(okRun.status).toBe(0);
    const okRes = JSON.parse(okRun.stdout).result;
    expect(okRes.caught).toBe(2);

    // Item 8: resume with mismatched --order fails PORT_AUDIT_RESUME_MISMATCH
    const badResume = runPort(['audit', '--resume', okRes.run_id, '--order', 'reverse', '--allow-repo-commands', '--json'], { cwd: repo, stateRoot });
    expect(badResume.status).toBe(2);
    expect(JSON.parse(badResume.stdout).error.code).toBe('PORT_AUDIT_RESUME_MISMATCH');
    const goodResume = runPort(['audit', '--resume', okRes.run_id, '--order', 'forward', '--allow-repo-commands', '--json'], { cwd: repo, stateRoot });
    expect(goodResume.status).toBe(0);

    // Item 6: malformed JSON sentinel on nonzero exit, 0-case exit 0, and pytest exit 5 all classify as incomplete (exit 4)
    for (const mode of ['malformed_json', 'zero_exit0', 'pytest_exit5']) {
      const r = runPort(['audit', '--mutant', 'm1', '--allow-repo-commands', '--json'], { cwd: repo, stateRoot, env: { TEST_MODE: mode } });
      expect(r.status).toBe(4);
      const parsed = JSON.parse(r.stdout);
      expect(parsed.error.code).toBe('PORT_AUDIT_INCOMPLETE');
      expect(parsed.result.caught).toBe(0);
      expect(parsed.result.survived).toBe(0);
      expect(parsed.result.unbuildable).toBe(1);
    }

    // Item 7: missing member-declared parity_files fails preflight
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'main',
      paths: { port_paths: ['src/**'] },
      ci_parity: { globs: ['tests/*.test.ts'] },
      member_map: [{ id: 'alpha', paths: ['src/**'], parity_files: ['tests/missing.test.ts'] }],
      audit: { mutants_file: '.gstack/mutants.json' },
      commands: { parity_test_cmd: { argv: ['bun', '-e', parityScript] } },
    }));
    commitAll(repo, 'missing declared parity');
    const missingPreflight = runPort(['audit', '--allow-repo-commands', '--json'], { cwd: repo, stateRoot });
    expect(missingPreflight.status).toBe(1);
    expect(JSON.parse(missingPreflight.stdout).error.code).toBe('PORT_SLICE_MISSING_PARITY');

    // Item 10: credential-bearing filenames from mutants_cmd are redacted before persisting/displaying
    const leaked = ['ghp', 'Z9y8'.repeat(9)].join('_');
    let unsafeErr = '';
    try {
      validateMutantSpecs([{ id: 'm1', file: `../${leaked}.ts`, find: 'a', replace: 'b' }], 'commands.mutants_cmd');
    } catch (err) {
      unsafeErr = (err as Error).message;
    }
    expect(unsafeErr).not.toContain(leaked);
    const cleanedSpecs = validateMutantSpecs(
      [{ id: 'm1', file: `src/${leaked}.ts`, find: 'a', replace: 'b' }],
      'commands.mutants_cmd',
    );
    expect(cleanedSpecs[0]!.file).not.toContain(leaked);
    expect(cleanedSpecs[0]!.file).toContain('REDACTED');
  }, 45_000);

  test('11: parity-summary counts pytest xfailed/xpassed/deselected/errors, Go indented skip, zero-test guard, and unittest skips', () => {
    const xf = parseParityTestSummary(Buffer.from('=== 2 passed, 1 xfailed in 0.12s ===\n'), 0, ['tests/a.py']);
    expect(xf.passedCases).toBe(2);
    expect(xf.skippedCases).toBe(1);
    expect(xf.failedCases).toBe(0);

    const xp = parseParityTestSummary(Buffer.from('=== 2 passed, 1 xpassed in 0.12s ===\n'), 0, ['tests/a.py']);
    expect(xp.passedCases).toBe(2);
    expect(xp.failedCases).toBe(1);

    const des = parseParityTestSummary(Buffer.from('=== 2 passed, 3 deselected in 0.12s ===\n'), 0, ['tests/a.py']);
    expect(des.passedCases).toBe(2);
    expect(des.skippedCases).toBe(3);

    const err = parseParityTestSummary(Buffer.from('=== 1 passed, 2 errors in 0.12s ===\n'), 1, ['tests/a.py']);
    expect(err.passedCases).toBe(1);
    expect(err.failedCases).toBe(2);

    const goIndented = parseParityTestSummary(
      Buffer.from('=== RUN   TestAlpha\n=== RUN   TestAlpha/sub\n    --- SKIP: TestAlpha/sub (0.00s)\n--- PASS: TestAlpha (0.00s)\nPASS\n'),
      0,
      ['pkg/alpha_test.go'],
    );
    expect(goIndented.passedCases).toBe(1);
    expect(goIndented.skippedCases).toBe(1);
    expect(goIndented.executedCases).toBe(2);

    const zeroWithStrayPass = parseParityTestSummary(Buffer.from('1 pass\nRan 0 tests\n'), 0, ['tests/a.test.ts']);
    expect(zeroWithStrayPass.executedCases).toBe(0);
    expect(zeroWithStrayPass.passedCases).toBe(0);

    const unittestSkip = parseParityTestSummary(
      Buffer.from('.s\n----------------------------------------------------------------------\nRan 2 tests in 0.001s\n\nOK (skipped=1)\n'),
      0,
      ['tests/test_alpha.py'],
    );
    expect(unittestSkip.executedCases).toBe(2);
    expect(unittestSkip.passedCases).toBe(1);
    expect(unittestSkip.skippedCases).toBe(1);
    expect(unittestSkip.failedCases).toBe(0);
  });

  test('12: sync non-origin remote, setup/build before gap_cmd[before], mid-push worktree TOCTOU, SHA-256 OID, materialize HEAD check, and extra_columns redaction', () => {
    // 12a + 12b + 12f: non-origin remote "upstream", setup_cmd + build_cmd run before gap_cmd[before], extra_columns redacted
    const bare = makeTempDir('gstack-port-upstream-');
    git(bare, ['init', '-q', '--bare', '-b', 'main']);
    const { repo, stateRoot } = initRepo();
    git(repo, ['remote', 'add', 'upstream', bare]);
    const gapSecret = 'super_secret_raw_token_987654321';
    writeFileRel(repo, 'src/alpha.ts', 'export const v = 1;\n');
    writeFileRel(repo, 'tests/alpha.test.ts', 'export const t = 1;\n');
    const gapScript = [
      'const fs = require("fs");',
      'if (!fs.existsSync("setup.done") || !fs.existsSync("build.done")) { console.error("missing setup/build"); process.exit(1); }',
      'const rows = [{ path: "src/alpha.ts", symbol: "fn", member: "core", callee: "c", count: 1, status: "refused", api_key: ' + JSON.stringify(gapSecret) + ' }];',
      'if (fs.existsSync("base-added.ts")) rows.push({ path: "base-added.ts", symbol: "fn2", member: "core", callee: "c2", count: 1, status: "refused", api_key: ' + JSON.stringify(gapSecret) + ' });',
      'console.log(rows.map((r) => JSON.stringify(r)).join(String.fromCharCode(10)));',
    ].join(' ');
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['src/**'] },
      arms: { reference_arm: 'ref', port_arms: ['port'] },
      ci_parity: { globs: ['tests/*.test.ts'] },
      commands: {
        setup_cmd: { argv: ['bun', '-e', 'require("fs").writeFileSync("setup.done", "1")'] },
        build_cmd: { argv: ['bun', '-e', 'require("fs").writeFileSync("build.done", "1")'] },
        parity_test_cmd: { argv: ['bun', '-e', 'console.log(JSON.stringify({ files_executed: ["tests/alpha.test.ts"], executed_cases: 1, passed_cases: 1, skipped_cases: 0, failed_cases: 0 }))'] },
        gap_cmd: { argv: ['bun', '-e', gapScript] },
      },
    }));
    commitAll(repo, 'base config');
    git(repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(repo, 'src/port-only.ts', 'export const p = 1;\n');
    commitAll(repo, 'trunk commit');
    git(repo, ['push', '-q', 'upstream', 'main', 'port/main']);
    git(repo, ['checkout', '-q', 'main']);
    writeFileRel(repo, 'base-added.ts', 'export const b = 1;\n');
    commitAll(repo, 'base advance');
    git(repo, ['push', '-q', 'upstream', 'main']);

    const syncRes = runPort(
      ['sync', '--remote', 'upstream', '--trunk', 'upstream/port/main', '--push', '--allow-repo-commands', '--json'],
      { cwd: repo, stateRoot },
    );
    expect(syncRes.status).toBe(0);
    expect(syncRes.stdout).not.toContain(gapSecret);
    const syncJson = JSON.parse(syncRes.stdout).result;
    expect(syncJson.remote_ref_state).toBe('pushed');
    expect(syncJson.new_gaps).toBe(1);
    expect(syncJson.gap_diff.added[0].extra_columns.api_key).toContain('REDACTED');

    // 12c: mid-push worktree checkout TOCTOU via bare pre-receive hook
    writeFileRel(repo, 'base-added-2.ts', 'export const b2 = 2;\n');
    commitAll(repo, 'base advance 2');
    git(repo, ['push', '-q', 'upstream', 'main']);
    const raceWt = path.join(makeTempDir('gstack-port-racewt-'), 'checked-out-trunk');
    const hookPath = path.join(bare, 'hooks', 'pre-receive');
    fs.writeFileSync(
      hookPath,
      `#!/bin/sh\nenv -u GIT_DIR -u GIT_WORK_TREE -u GIT_OBJECT_DIRECTORY -u GIT_ALTERNATE_OBJECT_DIRECTORIES -u GIT_QUARANTINE_PATH git -C "${repo}" worktree add -q "${raceWt}" port/main\n`,
      { mode: 0o755 },
    );
    const toctouRes = runPort(
      ['sync', '--remote', 'upstream', '--trunk', 'upstream/port/main', '--push', '--allow-repo-commands', '--json'],
      { cwd: repo, stateRoot },
    );
    expect(toctouRes.status).toBe(2);
    const toctouJson = JSON.parse(toctouRes.stdout);
    expect(toctouJson.error.code).toBe('PORT_TRUNK_CHECKED_OUT');
    expect(toctouJson.result.remote_ref_state).toBe('pushed');
    expect(toctouJson.result.local_ref_state).toBe('checked_out');
    fs.unlinkSync(hookPath);

    // 12e: --materialize-conflicts refuses when local HEAD != resolved trunk commit
    const mat = initRepo();
    const matBare = makeTempDir('gstack-port-matbare-');
    git(matBare, ['init', '-q', '--bare', '-b', 'main']);
    git(mat.repo, ['remote', 'add', 'origin', matBare]);
    writeFileRel(mat.repo, 'src/conflict.ts', 'export const x = 0;\n');
    writeFileRel(mat.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['src/**'] },
    }));
    commitAll(mat.repo, 'conflict base');
    git(mat.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(mat.repo, 'src/conflict.ts', 'export const x = 1;\n');
    commitAll(mat.repo, 'trunk conflict v1');
    git(mat.repo, ['push', '-q', 'origin', 'main', 'port/main']);
    writeFileRel(mat.repo, 'src/conflict.ts', 'export const x = 2;\n');
    commitAll(mat.repo, 'local trunk ahead of origin');
    git(mat.repo, ['checkout', '-q', 'main']);
    writeFileRel(mat.repo, 'src/conflict.ts', 'export const x = 99;\n');
    commitAll(mat.repo, 'base conflict');
    git(mat.repo, ['checkout', '-q', 'port/main']);
    const matRes = runPort(
      ['sync', '--trunk', 'origin/port/main', '--materialize-conflicts', '--json'],
      { cwd: mat.repo, stateRoot: mat.stateRoot },
    );
    expect(matRes.status).toBe(2);
    expect(JSON.parse(matRes.stdout).error.code).toBe('PORT_USAGE');

    // 12d: SHA-256 repository sync accepts 64-char object IDs
    const sha256 = initRepo(['--object-format=sha256']);
    writeFileRel(sha256.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['src/**'] },
    }));
    commitAll(sha256.repo, 'sha256 config');
    git(sha256.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(sha256.repo, 'src/a.ts', 'export const a = 1;\n');
    commitAll(sha256.repo, 'sha256 trunk');
    git(sha256.repo, ['checkout', '-q', 'main']);
    writeFileRel(sha256.repo, 'base.ts', 'export const b = 1;\n');
    commitAll(sha256.repo, 'sha256 base advance');
    const shaDry = runPort(['sync', '--dry-run', '--json'], { cwd: sha256.repo, stateRoot: sha256.stateRoot });
    expect(shaDry.status).toBe(0);
    expect(JSON.parse(shaDry.stdout).result.trunk_old.length).toBe(64);
  }, 45_000);

  test('13: status subtracts partially landed split file_parts, refuses empty merge-base, and binds FETCH_HEAD OID + remote', () => {
    // 13a: partially landed split file_parts subtracts landed lines from remaining gap and unlanded_slices
    const { repo, stateRoot } = initRepo();
    const baseSvc = [
      'import type { Driver } from "./driver";',
      'export class BigSvc implements Driver {',
      '  init(): number { return 0; }',
      '}',
      '',
    ].join('\n');
    const trunkSvcLines = [
      'import type { Driver, TaskArg } from "./driver";',
      'export class BigSvc implements Driver {',
      '  init(): number { return 0; }',
    ];
    for (let i = 1; i <= 5; i++) {
      trunkSvcLines.push(
        `  op${i}(v: number): number {`,
        `    const a = v + ${i};`,
        `    const b = a * 2;`,
        `    const c = b + 3;`,
        `    const d = c - 1;`,
        `    return d;`,
        '  }',
      );
    }
    trunkSvcLines.push('  req(x: TaskArg): number { return x.v; }', '}', '');
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({ schema_version: 1, base_branch: 'main', trunk_branch: 'port/main', paths: { port_paths: ['src/**'] }, limits: { cap_source_lines: 20 } }));
    writeFileRel(repo, 'src/driver.ts', 'export interface Driver { init(): number; }\n');
    writeFileRel(repo, 'src/big-svc.ts', baseSvc);
    commitAll(repo, 'split base');
    git(repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(repo, 'src/driver.ts', 'export interface TaskArg { v: number; }\nexport interface Driver { init(): number; req(x: TaskArg): number; }\n');
    writeFileRel(repo, 'src/big-svc.ts', trunkSvcLines.join('\n'));
    commitAll(repo, 'oversized cycle split');
    const planRes = runPort(['plan', '--trust', 'worktree', '--cap', '20', '--json'], { cwd: repo, stateRoot });
    expect(planRes.status).toBe(0);
    const plan = JSON.parse(planRes.stdout).result as {
      slices: Array<{ id: string; files: string[]; file_parts?: Array<{ path: string; part_index: number; lines: number; patch: string }> }>;
    };
    const splitSlices = plan.slices.filter((s) => (s.file_parts ?? []).some((fp) => fp.path === 'src/big-svc.ts'));
    expect(splitSlices.length).toBeGreaterThanOrEqual(3);

    // Apply all split parts of src/big-svc.ts except the last one onto main
    git(repo, ['checkout', '-q', 'main']);
    let curText = fs.readFileSync(path.join(repo, 'src/big-svc.ts'), 'utf8');
    let landedLines = 0;
    for (let i = 0; i < splitSlices.length - 1; i++) {
      const fp = splitSlices[i]!.file_parts!.find((p) => p.path === 'src/big-svc.ts')!;
      const next = applyPatch(curText, fp.patch);
      expect(typeof next).toBe('string');
      curText = next as string;
      landedLines += fp.lines;
    }
    writeFileRel(repo, 'src/big-svc.ts', curText);
    commitAll(repo, 'land early split parts on main');
    const stMid = runPort(['status', '--base', 'main', '--trunk', 'port/main', '--json'], { cwd: repo, stateRoot });
    expect(stMid.status).toBe(0);
    const stJson = JSON.parse(stMid.stdout).result;
    expect(stJson.slices_landed).toBeGreaterThanOrEqual(splitSlices.length - 1);
    expect(stJson.gap.port_paths.source_lines).toBeLessThanOrEqual(20);
    expect(stJson.unlanded_slices).toBe(stJson.slices_planned - stJson.slices_landed);
    expect(landedLines).toBeGreaterThan(20);

    // 13b: empty merge-base refuses with PORT_SHALLOW_CLONE
    const unrel = initRepo();
    writeFileRel(unrel.repo, '.gstack/port.json', JSON.stringify({ schema_version: 1, base_branch: 'main', trunk_branch: 'port/main', paths: { port_paths: ['src/**'] } }));
    commitAll(unrel.repo, 'main cfg');
    git(unrel.repo, ['checkout', '-q', '--orphan', 'port/main']);
    git(unrel.repo, ['rm', '-rfq', '.']);
    writeFileRel(unrel.repo, 'src/orphan.ts', 'export const o = 1;\n');
    commitAll(unrel.repo, 'orphan trunk');
    const unrelStatus = runPort(['status', '--base', 'main', '--trunk', 'port/main', '--json'], { cwd: unrel.repo, stateRoot: unrel.stateRoot });
    expect(unrelStatus.status).toBe(2);
    expect(JSON.parse(unrelStatus.stdout).error.code).toBe('PORT_SHALLOW_CLONE');

    // 13c: FETCH_HEAD freshness binds both object ID and remote URL
    const up = initRepo();
    writeFileRel(up.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['src/**'] },
      limits: { ref_stale_hours: 12 },
    }));
    commitAll(up.repo, 'up cfg');
    git(up.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(up.repo, 'src/a.ts', 'export const a = 1;\n');
    commitAll(up.repo, 'up trunk');
    git(up.repo, ['checkout', '-q', 'main']);

    const cloneParent = makeTempDir('gstack-port-fclone-');
    const cloneDir = path.join(cloneParent, 'clone');
    const cloneState = makeTempDir('gstack-port-fstate-');
    git(cloneParent, ['clone', '-q', up.repo, cloneDir]);
    git(cloneDir, ['pack-refs', '--all']);
    const packed = path.join(cloneDir, '.git', 'packed-refs');
    const oldSec = Math.floor((Date.now() - 24 * 3_600_000) / 1000);
    fs.utimesSync(packed, oldSec, oldSec);
    const fetchHead = path.join(cloneDir, '.git', 'FETCH_HEAD');
    const mainSha = git(cloneDir, ['rev-parse', 'origin/main']);

    // Same branch & remote but WRONG OID -> still stale
    fs.writeFileSync(fetchHead, `${'1'.repeat(40)}\t\tbranch 'main' of ${up.repo}\n`);
    const wrongOid = runPort(['status', '--base', 'origin/main', '--trunk', 'origin/port/main', '--json'], { cwd: cloneDir, stateRoot: cloneState });
    expect(JSON.parse(wrongOid.stdout).result.ref_freshness).toBe('stale');

    // Same OID & branch but WRONG remote -> still stale
    fs.writeFileSync(fetchHead, `${mainSha}\t\tbranch 'main' of /tmp/unrelated-other-remote\n`);
    const wrongRemote = runPort(['status', '--base', 'origin/main', '--trunk', 'origin/port/main', '--json'], { cwd: cloneDir, stateRoot: cloneState });
    expect(JSON.parse(wrongRemote.stdout).result.ref_freshness).toBe('stale');

    // Matching OID + branch + remote -> ok
    fs.writeFileSync(fetchHead, `${mainSha}\t\tbranch 'main' of ${up.repo}\n`);
    const rightFetch = runPort(['status', '--base', 'origin/main', '--trunk', 'origin/port/main', '--json'], { cwd: cloneDir, stateRoot: cloneState });
    expect(JSON.parse(rightFetch.stdout).result.ref_freshness).toBe('ok');
  }, 45_000);

  test('14: non-UTF-8 git path bytes stay distinct, legacy fallback skips 160000 gitlinks and chunks batch reads, and globstar matches newlines', () => {
    // 14a: non-UTF-8 raw path bytes never collide through U+FFFD
    const p80 = decodeGitPathBytes(Buffer.from([0x73, 0x72, 0x63, 0x2f, 0x80, 0x2e, 0x74, 0x78, 0x74]));
    const p81 = decodeGitPathBytes(Buffer.from([0x73, 0x72, 0x63, 0x2f, 0x81, 0x2e, 0x74, 0x78, 0x74]));
    const pe9 = decodeGitPathBytes(Buffer.from([0x73, 0x72, 0x63, 0x2f, 0xe9, 0x2e, 0x74, 0x78, 0x74]));
    const pUtf8 = decodeGitPathBytes(Buffer.from('src/é.txt', 'utf8'));
    const pRawFf = decodeGitPathBytes(Buffer.from([0x61, 0x2f, 0xff]));
    const pLitPctFf = decodeGitPathBytes(Buffer.from('a/%ff', 'utf8'));
    const pRawPctFf = decodeGitPathBytes(Buffer.from([0x61, 0x2f, 0x25, 0xff]));
    const pLitPct25Ff = decodeGitPathBytes(Buffer.from('a/%25%ff', 'utf8'));
    expect(p80).not.toBe(p81);
    expect(p80).not.toContain('\uFFFD');
    expect(p81).not.toContain('\uFFFD');
    expect(pe9).not.toBe(pUtf8);
    expect(pUtf8).toBe('src/é.txt');
    expect(pLitPctFf).toBe('a/%ff');
    expect(pRawFf).not.toBe(pLitPctFf);
    expect(pRawPctFf).not.toBe(pLitPct25Ff);
    expect(decodeGitPathBytes(Buffer.from([0x61, 0x00, 0x66, 0x66]))).not.toBe(decodeGitPathBytes(Buffer.from([0x61, 0xff])));
    for (const sample of [
      Buffer.from([0x61, 0x2f, 0xff]),
      Buffer.from('a/%ff', 'utf8'),
      Buffer.from([0x61, 0x2f, 0x25, 0xff]),
      Buffer.from([0x61, 0x00, 0x66, 0x66]),
    ]) {
      expect(encodeGitPathBytes(decodeGitPathBytes(sample)).equals(sample)).toBe(true);
    }

    const { repo } = initRepo();
    const baseSha = git(repo, ['rev-parse', 'HEAD']);
    const blobOid = git(repo, ['hash-object', '-w', '--stdin'], undefined);
    // Add distinct non-UTF-8 paths AND a literal %80.txt path via git mktree / commit-tree (platform-independent!)
    const subInput = Buffer.concat([
      Buffer.from('100644 blob ' + blobOid + '\t'),
      Buffer.from([0x80, 0x2e, 0x74, 0x78, 0x74, 0x00]),
      Buffer.from('100644 blob ' + blobOid + '\t'),
      Buffer.from([0x81, 0x2e, 0x74, 0x78, 0x74, 0x00]),
      Buffer.from('100644 blob ' + blobOid + '\t%80.txt\0'),
    ]);
    const mkSub = spawnSync('git', ['mktree', '-z'], { cwd: repo, input: subInput, timeout: 15_000 });
    expect(mkSub.status).toBe(0);
    const subTreeOid = mkSub.stdout.toString('utf8').trim();
    const mkRoot = spawnSync('git', ['mktree', '-z'], {
      cwd: repo,
      input: Buffer.from(`040000 tree ${subTreeOid}\tsrc\0`),
      timeout: 15_000,
    });
    expect(mkRoot.status).toBe(0);
    const rawTreeOid = mkRoot.stdout.toString('utf8').trim();
    const nonUtfCommit = git(repo, ['commit-tree', rawTreeOid, '-p', baseSha, '-m', 'raw non-utf8 paths']);
    const entries = listTreeEntries(repo, nonUtfCommit);
    expect(entries.size).toBe(3);
    expect(entries.has('src/%80.txt')).toBe(true);
    expect([...entries.keys()].every((k) => !k.includes('\uFFFD'))).toBe(true);
    const diff = diffNumstatAndRaw(repo, baseSha, nonUtfCommit, { forceLegacyBinaryFallback: true });
    expect(diff.filter((d) => d.status === 'A').length).toBe(3);

    // End-to-end plan --verify on Linux materializes both raw non-UTF-8 bytes and literal %80.txt identically to trunk
    if (process.platform === 'linux') {
      const { repo: vRepo, stateRoot: vState } = initRepo();
      const vBase = git(vRepo, ['rev-parse', 'HEAD']);
      const vBlob = git(vRepo, ['hash-object', '-w', '--stdin'], undefined);
      const vSub = Buffer.concat([
        Buffer.from('100644 blob ' + vBlob + '\t'),
        Buffer.from([0x80, 0x2e, 0x74, 0x78, 0x74, 0x00]),
        Buffer.from('100644 blob ' + vBlob + '\t%80.txt\0'),
      ]);
      const vSubOid = spawnSync('git', ['mktree', '-z'], { cwd: vRepo, input: vSub, timeout: 15_000 }).stdout.toString('utf8').trim();
      const vBaseEntries = spawnSync('git', ['ls-tree', '-z', vBase], { cwd: vRepo, timeout: 15_000 }).stdout;
      const vRootInput = Buffer.concat([vBaseEntries, Buffer.from(`040000 tree ${vSubOid}\tsrc\0`)]);
      const vRootOid = spawnSync('git', ['mktree', '-z'], { cwd: vRepo, input: vRootInput, timeout: 15_000 }).stdout.toString('utf8').trim();
      const vTrunkCommit = git(vRepo, ['commit-tree', vRootOid, '-p', vBase, '-m', 'add raw and percent paths']);
      git(vRepo, ['branch', '-f', 'port/main', vTrunkCommit]);
      fs.mkdirSync(path.join(vRepo, '.gstack'), { recursive: true });
      fs.writeFileSync(path.join(vRepo, '.gstack', 'port.json'), JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
        commands: { verify_cmd: { argv: [process.execPath, '-e', 'process.exit(0)'] } },
      }, null, 2));
      const vr = runPort(['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--json'], { cwd: vRepo, stateRoot: vState });
      expect(vr.status).toBe(0);
      const vJson = JSON.parse(vr.stdout);
      expect(vJson.result.plan_status).toBe('verified');
      expect(vJson.result.slices.at(-1).verified_tree).toBe(vRootOid);
    }

    // 14b: mode 160000 gitlink entry skipped in legacy fallback + chunked cat-file --batch
    git(repo, ['update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},vendor/submod`]);
    const glTree = git(repo, ['write-tree']);
    const glCommit = git(repo, ['commit-tree', glTree, '-p', baseSha, '-m', 'add gitlink']);
    const glDiff = diffNumstatAndRaw(repo, baseSha, glCommit, { forceLegacyBinaryFallback: true });
    expect(glDiff.some((d) => d.path === 'vendor/submod' && d.newMode === '160000')).toBe(true);

    const oids: string[] = [];
    for (let i = 0; i < 5; i++) {
      writeFileRel(repo, `src/f${i}.ts`, `export const v${i} = ${i};\n`);
      oids.push(git(repo, ['hash-object', '-w', `src/f${i}.ts`]));
    }
    let batchCalls = 0;
    const blobs = readBlobsBatchChunked(
      (cwd, args, opts) => {
        if (args.includes('--batch')) batchCalls++;
        return runGitBuffer(cwd, args, opts);
      },
      repo,
      oids,
      { maxChunkCount: 2 },
    );
    expect(blobs.size).toBe(5);
    expect(batchCalls).toBe(3);

    // 14c: globstar ** matches filenames containing literal newline
    expect(globMatch('src/alpha\nbeta.ts', 'src/**')).toBe(true);
    expect(globMatch('dir/a\nb/file.ts', '**/*.ts')).toBe(true);
    expect(globMatch('first\nsecond', '**')).toBe(true);
  });

  test('15: name-deps-match bounds regex work on huge single-line minified blobs while preserving normal lines', () => {
    const hugeMinified = 'var x=1;' + 'a:b<c,d:e<f;'.repeat(40_000) + 'import { Foo } from "./foo";';
    const mixed = hugeMinified + '\nimport { Alpha } from "./alpha";\nconst x: Alpha = getAlpha();\nconsole.log(x.addedProp);\n';
    expect(boundSourceLines(mixed)).not.toContain('a:b<c,d:e<f;');

    const t0 = Date.now();
    const imports = extractTsNamedImports(mixed);
    const recv = collectReceiversForSymbol(mixed, 'Alpha');
    const hit = importerReferencesAnyMember(mixed, 'Alpha', new Set(['addedProp']), new Set(), new Set());
    const edge = classifyTsSymbolImportEdge(
      mixed,
      'Alpha',
      {
        name: 'Alpha',
        kind: 'interface',
        change: 'modified',
        addedMembers: new Set(['addedProp']),
        addedRequiredMembers: new Set(),
        changedMembers: new Set(),
        unionHardMembers: new Set(),
        signatureBroken: false,
      },
      false,
    );
    const elapsed = Date.now() - t0;

    expect(elapsed).toBeLessThan(5000);
    expect(imports.some((i) => i.specifier === './alpha')).toBe(true);
    expect(recv.receivers.has('x')).toBe(true);
    expect(hit).toBe(true);
    expect(edge).toBe('hard');
  });
});
