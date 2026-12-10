import { afterEach, describe, expect, test } from 'bun:test';
import { applyPatch } from 'diff';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { extractCaughtBy } from '../lib/port/audit';
import { loadResumeJournal } from '../lib/port/audit-catalog';
import { getPortStateDir, parseParityTestSummary } from '../lib/port/check-slice';
import { readTextBlobsBounded } from '../lib/port/name-deps';
import { buildGitUnifiedPatch } from '../lib/port/plan-hunk-parse';
import { assertSafeCandidateCiEvent, enforceBunIsolation, redactCompleteOutput, clipRedactedTail, REDACTED_WITHHELD, runAdapterCommand } from '../lib/port/exec';
import { diffGapRows } from '../lib/port/gap-rows';
import { globMatch, listWorktrees } from '../lib/port/git';
import { PLAN_DRAFT_NOTE, formatFooter, renderCheckSliceText, sanitizeValue } from '../lib/port/report';
import { resolveOpenSlices } from '../lib/port/status';
import { PORT_RESULT_CODES } from '../lib/result-codes-port';
import { spawnSync } from '../lib/spawn-sync';

const ROOT = path.resolve(import.meta.dir, '..');
const PORT_BIN = path.join(ROOT, 'bin', 'gstack-port');

const tempDirs: string[] = [];

function makeTempDir(prefix = 'gstack-port-test-'): string {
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

function buildPortEnv(
  stateRoot: string,
  extraEnv?: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.CI;
  delete env.GITHUB_ACTIONS;
  delete env.GITHUB_BASE_REF;
  delete env.GITHUB_EVENT_NAME;
  delete env.GSTACK_PORT_CI_EVENT;
  delete env.GSTACK_PORT_FORCE_LEGACY_BINARY;
  env.GSTACK_STATE_ROOT = stateRoot;
  env.GSTACK_HOME = stateRoot;
  env.GIT_AUTHOR_NAME = 'Port Test';
  env.GIT_AUTHOR_EMAIL = 'port-test@example.com';
  env.GIT_COMMITTER_NAME = 'Port Test';
  env.GIT_COMMITTER_EMAIL = 'port-test@example.com';
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  return env;
}

function runPort(
  args: string[],
  opts: { cwd: string; stateRoot: string; env?: Record<string, string | undefined>; timeout?: number },
): { status: number | null; stdout: string; stderr: string } {
  const env = buildPortEnv(opts.stateRoot, opts.env);
  const r = spawnSync(process.execPath, [...bunIsolationArgs(), PORT_BIN, ...args], {
    cwd: opts.cwd,
    encoding: 'utf8',
    timeout: opts.timeout ?? 60_000,
    env,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

interface JointSliceView {
  index: number;
  source_lines: number;
  files: string[];
  file_parts?: Array<{ path: string; part_index: number; total_parts: number; lines: number; patch: string }>;
}

/** Index of the first slice that adds a line matching `pattern` to `file`, as a whole file or as one of its parts. */
function sliceAdding(slices: readonly JointSliceView[], file: string, pattern: RegExp): number {
  const added = new RegExp('^\\+.*(?:' + pattern.source + ')', 'm');
  return slices.findIndex((s) => s.files.includes(file) || (s.file_parts ?? []).some((p) => p.path === file && added.test(p.patch)));
}

function initBaseRepo(): { repo: string; stateRoot: string } {
  const repo = makeTempDir('gstack-port-repo-');
  const stateRoot = makeTempDir('gstack-port-state-');
  git(repo, ['init', '-q', '-b', 'main']);
  writeFileRel(repo, 'README.md', '# sample repo\n');
  writeFileRel(repo, 'src/shared.ts', 'export const VERSION = 1;\n');
  commitAll(repo, 'initial main', '2026-12-04T00:00:00Z');
  return { repo, stateRoot };
}

function linesOf(prefix: string, count: number): string {
  return Array.from({ length: count }, (_, i) => `export const ${prefix}_${i} = ${i};`).join('\n') + '\n';
}

describe('bin/gstack-port PR 1', () => {
  test('PORT_* registry metadata walk + PORT_COMMANDS_DISABLED fix asks human', () => {
    const entries = Object.entries(PORT_RESULT_CODES);
    expect(entries.length).toBeGreaterThanOrEqual(35);
    for (const [code, row] of entries) {
      expect(code.startsWith('PORT_')).toBe(true);
      expect(row.anchor).toMatch(/^port-[a-z0-9-]+$/);
      expect(row.summary.length).toBeGreaterThan(5);
      expect(row.fix.length).toBeGreaterThan(5);
      expect(['none', 'local_worktree_only', 'state_root_only', 'ref_updated', 'remote_pushed']).toContain(row.side_effects);
      expect(['fix_input', 'fix_code', 'ask_human', 'retry_after_sync', 'retry_after_lock', 'rerun_upgrade', 'inspect_trace']).toContain(row.recovery);
      expect(typeof row.max_retries).toBe('number');
      expect(row.max_retries).toBeGreaterThanOrEqual(0);
      expect([1, 2, 3, 4, 70]).toContain(row.exit_code);
    }
    expect(PORT_RESULT_CODES.PORT_COMMANDS_DISABLED.fix.toLowerCase()).toContain('ask');
    expect(PORT_RESULT_CODES.PORT_COMMANDS_DISABLED.recovery).toBe('ask_human');
  });

  test('parity and gaps are real commands that need their config', () => {
    const { repo, stateRoot } = initBaseRepo();
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
    }));
    commitAll(repo, 'adopt port config', '2026-12-04T00:01:00Z');
    git(repo, ['branch', 'port/main']);
    for (const sub of ['parity', 'gaps']) {
      const r = runPort([sub, '--base', 'main', '--json'], { cwd: repo, stateRoot });
      expect(r.status).toBe(2);
      const parsed = JSON.parse(r.stdout);
      expect(parsed.ok).toBe(false);
      expect(parsed.exit_code).toBe(2);
      expect(parsed.error.code).toBe('PORT_CONFIG_INVALID');
      expect(r.stderr).toContain('PORT_CONFIG_INVALID');
    }
  });

  test('schema prints pure JSON Schema for config, mutants, member-map, envelope', () => {
    const { repo, stateRoot } = initBaseRepo();
    for (const kind of ['config', 'mutants', 'member-map', 'envelope']) {
      const r = runPort(['schema', '--kind', kind], { cwd: repo, stateRoot });
      expect(r.status).toBe(0);
      const parsed = JSON.parse(r.stdout);
      expect(parsed.$schema).toContain('json-schema.org');
      expect(r.stdout).not.toContain('PORT: cmd=');
    }
  });

  test('clean-checkout init-config --detect works and verifies Claude/Codex layout paths', () => {
    const { repo, stateRoot } = initBaseRepo();
    git(repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(repo, 'crates/engine/lib.rs', linesOf('eng', 40));
    writeFileRel(repo, 'tests/parity/engine.test.ts', 'test("ok", () => {});\n');
    writeFileRel(repo, 'tests/fixtures/input.json', '{"sample":1}\n');
    writeFileRel(repo, '.github/workflows/ci.yml', 'name: ci\n');
    commitAll(repo, 'add port code');

    const det = runPort(['init-config', '--detect', '--base', 'main'], { cwd: repo, stateRoot });
    expect(det.status).toBe(0);
    expect(det.stdout).toContain('PORT: cmd=init-config status=ok');
    expect(det.stdout).toContain('evidence:');
    const cfg = JSON.parse(fs.readFileSync(path.join(repo, '.gstack/port.json'), 'utf8'));
    expect(cfg.schema_version).toBe(1);
    expect(cfg.base_branch).toBe('main');
    expect(cfg.trunk_branch).toBe('port/main');
    expect(cfg.paths.port_paths).toEqual(['crates/**']);
    expect(cfg.ci_parity?.globs).toEqual(['tests/**/*.test.*']);
    expect(cfg.ci_parity?.globs).not.toContain('tests/**');

    // Refuses overwrite without --force
    const dup = runPort(['init-config', '--detect', '--base', 'main'], { cwd: repo, stateRoot });
    expect(dup.status).toBe(2);
    expect(dup.stderr).toContain('PORT_CONFIG_INVALID');

    // Works with --force and clean plan run
    const force = runPort(['init-config', '--base', 'main', '--port-path', 'crates/**', '--force'], { cwd: repo, stateRoot });
    expect(force.status).toBe(0);
    const plan = runPort(['plan', '--base', 'main', '--trunk', 'port/main', '--json'], { cwd: repo, stateRoot });
    expect(plan.status).toBe(0);
    const planJson = JSON.parse(plan.stdout);
    expect(planJson.result.slices.length).toBe(2);
    expect(planJson.result.slices.some((s: { strict: boolean }) => s.strict)).toBe(true);

    // Fails PORT_USAGE naming --port-path when no dominant directory exists
    const emptyRepo = initBaseRepo();
    const failDet = runPort(['init-config', '--detect', '--base', 'main', '--trunk', 'main'], {
      cwd: emptyRepo.repo,
      stateRoot: emptyRepo.stateRoot,
    });
    expect(failDet.status).toBe(2);
    expect(failDet.stderr).toContain('--port-path');

    // Verify Claude SKILL.md has zero Codex paths while docs/port.md documents both layouts
    const skillDoc = fs.readFileSync(path.join(ROOT, 'port/SKILL.md'), 'utf8');
    const portDoc = fs.readFileSync(path.join(ROOT, 'docs/port.md'), 'utf8');
    expect(skillDoc).toContain('~/.claude/skills/gstack/bin/gstack-port');
    expect(skillDoc).not.toContain('~/.codex/');
    expect(portDoc).toContain('~/.codex/skills/gstack/bin/gstack-port');
  });

  test('config strict validation, KNOWN_FUTURE_KEYS, base mismatch, CI trust, and adoption bootstrap', () => {
    const { repo, stateRoot } = initBaseRepo();
    git(repo, ['checkout', '-q', '-b', 'port/main']);

    // Unknown future key reports JSON pointer, source, gstack version, and /gstack-upgrade
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
      shadow_mode: true,
    }));
    const fut = runPort(['plan', '--base', 'main'], { cwd: repo, stateRoot });
    expect(fut.status).toBe(2);
    expect(fut.stderr).toContain('/shadow_mode');
    expect(fut.stderr).toContain('/gstack-upgrade');
    expect(fut.stderr).toContain('PORT_CONFIG_INVALID');

    // Mutually exclusive member_map and member_map_file
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
      member_map: [{ id: 'a', paths: ['crates/**'] }],
      member_map_file: '.gstack/members.json',
    }));
    const excl = runPort(['plan', '--base', 'main'], { cwd: repo, stateRoot });
    expect(excl.status).toBe(2);
    expect(excl.stderr).toContain('mutually exclusive');

    // Adoption PR bootstrap: --ci with config ONLY in worktree (not on base yet) validates strictly & exits 0 with 0 commands
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
      commands: { deps_cmd: { argv: ['false'] } },
    }));
    const boot = runPort(['plan', '--ci', '--base', 'main', '--allow-repo-commands', '--json'], { cwd: repo, stateRoot });
    expect(boot.status).toBe(0);
    const bootJson = JSON.parse(boot.stdout);
    expect(bootJson.config_source).toBe('worktree-bootstrap');
    expect(bootJson.result.status).toBe('bootstrap');
    expect(bootJson.result.commands_executed).toBe(0);

    // CI refuses --trust worktree and --config
    const refuseTrust = runPort(['plan', '--ci', '--trust', 'worktree', '--base', 'main'], { cwd: repo, stateRoot });
    expect(refuseTrust.status).toBe(2);
    expect(refuseTrust.stderr).toContain('PORT_USAGE');

    const refuseCfg = runPort(['plan', '--ci', '--config', '.gstack/port.json', '--base', 'main'], { cwd: repo, stateRoot });
    expect(refuseCfg.status).toBe(2);
    expect(refuseCfg.stderr).toContain('PORT_USAGE');

    // Explicit --base differing from config.base_branch fails PORT_USAGE unless --override-base
    git(repo, ['branch', 'other-base', 'main']);
    git(repo, ['checkout', '-q', 'other-base']);
    writeFileRel(repo, 'other.txt', 'diverged\n');
    git(repo, ['add', 'other.txt']);
    git(repo, ['commit', '-q', '-m', 'other base commit']);
    git(repo, ['checkout', '-q', 'port/main']);
    const mismatch = runPort(['plan', '--trust', 'worktree', '--base', 'other-base'], { cwd: repo, stateRoot });
    expect(mismatch.status).toBe(2);
    expect(mismatch.stderr).toContain('--override-base');
    const overridden = runPort(['plan', '--trust', 'worktree', '--base', 'other-base', '--override-base'], { cwd: repo, stateRoot });
    expect(overridden.status).toBe(0);
  });

  test('.gitattributes spoof + <2.41 fallback + UTF-16 uncountable source vs fixture binary + renames/mode-only', () => {
    const { repo, stateRoot } = initBaseRepo();
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: {
        port_paths: ['crates/**'],
        fixture_globs: ['crates/fixtures/**'],
        lockfile_globs: ['Cargo.lock'],
      },
      limits: { cap_source_lines: 500 },
    }));
    writeFileRel(repo, 'crates/old name.rs', 'fn old() {}\n');
    commitAll(repo, 'config on main');

    git(repo, ['checkout', '-q', '-b', 'port/main']);
    // Spoof .gitattributes: mark text *.rs as binary, and mark binary *.utf16 as text!
    writeFileRel(repo, '.gitattributes', '*.rs binary\n*.utf16 text\n');
    writeFileRel(repo, 'crates/mod.rs', linesOf('spoofed', 25));
    writeFileRel(repo, 'crates/fixtures/sample.bin', Buffer.from([0x00, 0x01, 0x02, 0x03]));
    writeFileRel(repo, 'Cargo.lock', linesOf('lock', 800));
    // Rename file with space in name
    git(repo, ['mv', 'crates/old name.rs', 'crates/new name.rs']);
    commitAll(repo, 'spoofed text + fixture binary + lockfile + rename');

    // Both git >= 2.41 (--attr-source) and forced <2.41 legacy fallback count spoofed text & exclude lockfile from cap!
    for (const forceLegacy of [undefined, '1']) {
      const r = runPort(['plan', '--base', 'main', '--trunk', 'port/main', '--json'], {
        cwd: repo,
        stateRoot,
        env: forceLegacy ? { GSTACK_PORT_FORCE_LEGACY_BINARY: forceLegacy } : {},
      });
      expect(r.status).toBe(0);
      const j = JSON.parse(r.stdout);
      expect(j.result.total_source_lines).toBe(25);
      expect(j.result.total_excluded_lines).toBe(800);
      const lockSlice = j.result.slices.find((s: { files: string[] }) => s.files.includes('Cargo.lock'));
      expect(lockSlice.strict).toBe(true);
      expect(lockSlice.source_lines).toBe(0);
    }

    // Add UTF-16 source file (contains NUL bytes) under port_paths, spoofed as text in .gitattributes -> exit 4!
    const utf16 = Buffer.from('export const x = 1;\n'.repeat(20), 'utf16le');
    writeFileRel(repo, 'crates/utf16_src.utf16', utf16);
    commitAll(repo, 'add utf16 source');

    for (const forceLegacy of [undefined, '1']) {
      const r = runPort(['plan', '--base', 'main', '--trunk', 'port/main', '--json'], {
        cwd: repo,
        stateRoot,
        env: forceLegacy ? { GSTACK_PORT_FORCE_LEGACY_BINARY: forceLegacy } : {},
      });
      expect(r.status).toBe(4);
      const j = JSON.parse(r.stdout);
      expect(j.error.code).toBe('PORT_SLICE_UNCOUNTABLE_SOURCE');
      expect(j.result.uncountable_sources).toContain('crates/utf16_src.utf16');
    }
  });

  test('plan detects oversized SCC with cycle_break, renders full table on exit 1, and emits working diverged 3-way slice cut', () => {
    const { repo, stateRoot } = initBaseRepo();
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
      limits: { cap_source_lines: 30 },
      ci_parity: { globs: ['tests/**/*.test.ts'], require_per_slice: true },
      member_map: [
        { id: 'alpha', paths: ['crates/alpha/**'], depends_on: ['beta'], parity_files: ['tests/alpha.test.ts'] },
        { id: 'beta', paths: ['crates/beta/**'], depends_on: ['alpha'], parity_files: ['tests/beta.test.ts'] },
      ],
    }));
    writeFileRel(repo, 'crates/shared_doc.txt', 'line1\nline2\nline3\nline4\nline5\n');
    commitAll(repo, 'base setup');

    git(repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(repo, 'crates/alpha/a.rs', linesOf('a', 20));
    writeFileRel(repo, 'crates/beta/b.rs', linesOf('b', 20));
    writeFileRel(repo, 'tests/alpha.test.ts', 'test("a", () => {});\n');
    writeFileRel(repo, 'tests/beta.test.ts', 'test("b", () => {});\n');
    commitAll(repo, 'trunk cycle');

    const sccRes = runPort(['plan', '--base', 'main', '--trunk', 'port/main'], { cwd: repo, stateRoot });
    expect(sccRes.status).toBe(1);
    expect(sccRes.stderr).toContain('PORT_SLICE_SCC_OVERSIZED');
    expect(sccRes.stdout).toContain('| # | Slice |');
    expect(sccRes.stdout).toContain('cycle_break');
    expect(sccRes.stdout).toContain('PORT: cmd=plan status=error code=PORT_SLICE_SCC_OVERSIZED exit=1');

    // Diverged-base 3-way slice cut recipe preserves non-overlapping base fix and never uses git restore --source
    const divRepo = initBaseRepo();
    writeFileRel(divRepo.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
    }));
    writeFileRel(divRepo.repo, 'crates/mod.rs', 'line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\n');
    commitAll(divRepo.repo, 'base mod');

    git(divRepo.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(divRepo.repo, 'crates/mod.rs', 'line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8_from_trunk\n');
    commitAll(divRepo.repo, 'trunk bottom change');

    git(divRepo.repo, ['checkout', '-q', 'main']);
    writeFileRel(divRepo.repo, 'crates/mod.rs', 'line1_from_base\nline2\nline3\nline4\nline5\nline6\nline7\nline8\n');
    commitAll(divRepo.repo, 'base top hotfix');

    const divPlan = runPort(['plan', '--base', 'main', '--trunk', 'port/main', '--json'], {
      cwd: divRepo.repo,
      stateRoot: divRepo.stateRoot,
    });
    expect(divPlan.status).toBe(0);
    const slice = JSON.parse(divPlan.stdout).result.slices[0];
    expect(slice.cut_mode).toBe('diverged_3way');
    expect(slice.cut_commands.length).toBe(1);
    expect(slice.cut_commands[0]).toContain('git apply --3way');
    expect(slice.cut_commands[0]).not.toContain('git restore');

    // Execute the exact 3-way patch on a slice branch off main and verify base hotfix is preserved!
    git(divRepo.repo, ['checkout', '-q', '-b', 'slice/test', 'main']);
    const mb = JSON.parse(divPlan.stdout).result.merge_base;
    const patch = git(divRepo.repo, ['diff', '--binary', mb, 'port/main', '--', 'crates/mod.rs']);
    const applyRes = spawnSync('git', ['apply', '--3way'], {
      cwd: divRepo.repo,
      input: patch + '\n',
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(applyRes.status).toBe(0);
    const mergedContent = fs.readFileSync(path.join(divRepo.repo, 'crates/mod.rs'), 'utf8');
    expect(mergedContent).toContain('line1_from_base');
    expect(mergedContent).toContain('line8_from_trunk');
  });

  test('check-slice --run-parity runs in clean detached <head> worktree, rejects unrelated tests & tracked receipts, and writes 0600 receipt', () => {
    const { repo, stateRoot } = initBaseRepo();
    writeFileRel(repo, 'scripts/run-parity.ts', `
import * as fs from 'node:fs';
const arm = process.env.GSTACK_PORT_ARM || 'default';
const files = process.argv.slice(2);
const src = fs.readFileSync('crates/core/mod.rs', 'utf8');
if (src.includes('BROKEN_IN_HEAD')) {
  console.error('parity failed on ' + arm);
  process.exit(1);
}
console.log(JSON.stringify({
  files_executed: files,
  executed_cases: files.length * 2,
  passed_cases: files.length * 2,
  skipped_cases: 0,
  failed_cases: 0,
}));
`);
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'], test_globs: ['tests/**'] },
      arms: { reference_arm: 'ts', port_arms: ['rust'] },
      ci_parity: { globs: ['tests/**/*.test.ts'], require_per_slice: true },
      member_map: [{ id: 'core', paths: ['crates/core/**'], parity_files: ['tests/core.test.ts'] }],
      commands: {
        parity_test_cmd: { argv: ['bun', 'scripts/run-parity.ts', '{files}'] },
      },
    }));
    commitAll(repo, 'base config');

    // Submitted slice commit has a bug, even though live working tree is fixed locally!
    git(repo, ['checkout', '-q', '-b', 'slice/core']);
    writeFileRel(repo, 'crates/core/mod.rs', '// BROKEN_IN_HEAD\nexport const x = 1;\n');
    writeFileRel(repo, 'tests/core.test.ts', 'test("core", () => {});\n');
    writeFileRel(repo, 'tests/unrelated.test.ts', 'test("other", () => {});\n');
    commitAll(repo, 'broken submitted head');
    // Fix ONLY in dirty live checkout (NOT committed)
    writeFileRel(repo, 'crates/core/mod.rs', '// FIXED_ONLY_IN_LIVE_TREE\nexport const x = 1;\n');

    // Must fail exit 1 because --run-parity runs against clean detached <head>, NOT dirty live tree!
    const failHead = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--run-parity', '--allow-repo-commands', '--json'], { cwd: repo, stateRoot });
    expect(failHead.status).toBe(1);
    expect(JSON.parse(failHead.stdout).error.code).toBe('PORT_PARITY_FAILED');

    // Commit the fix, then test passing an unrelated passing test file -> must fail PORT_SLICE_MISSING_PARITY!
    commitAll(repo, 'fixed head');
    const unrelated = runPort([
      'check-slice', '--base', 'main', '--head', 'HEAD', '--run-parity',
      '--parity-files', 'tests/unrelated.test.ts', '--allow-repo-commands', '--json',
    ], { cwd: repo, stateRoot });
    expect(unrelated.status).toBe(1);
    const unJ = JSON.parse(unrelated.stdout);
    expect(unJ.error.code).toBe('PORT_SLICE_MISSING_PARITY');
    expect(unJ.result.missing_parity_files).toContain('tests/core.test.ts');

    // Unsafe CI event pull_request_target refused
    const unsafeEvt = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--run-parity', '--allow-repo-commands'], {
      cwd: repo,
      stateRoot,
      env: { GITHUB_EVENT_NAME: 'pull_request_target' },
    });
    expect(unsafeEvt.status).toBe(2);
    expect(unsafeEvt.stderr).toContain('PORT_UNSAFE_CI_EVENT');

    // Full valid run passes and writes tree-bound 0600 receipt
    const ok = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--run-parity', '--allow-repo-commands', '--json'], { cwd: repo, stateRoot });
    expect(ok.status).toBe(0);
    const okJson = JSON.parse(ok.stdout);
    expect(okJson.result.parity_executed).toBe(true);
    expect(okJson.result.receipt_verified).toBe(true);
    expect(fs.existsSync(okJson.result.receipt_path)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(okJson.result.receipt_path).mode & 0o777).toBe(0o600);
    }

    // Static verification with state-root receipt passes
    const verifyOk = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--receipt', okJson.result.receipt_path], { cwd: repo, stateRoot });
    expect(verifyOk.status).toBe(0);

    // Committing a receipt inside <head> is refused with PORT_UNTRUSTED_RECEIPT (exit 2)
    fs.copyFileSync(okJson.result.receipt_path, path.join(repo, 'fake-receipt.json'));
    commitAll(repo, 'track fake receipt');
    const tracked = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--receipt', path.join(repo, 'fake-receipt.json')], { cwd: repo, stateRoot });
    expect(tracked.status).toBe(2);
    expect(tracked.stderr).toContain('PORT_UNTRUSTED_RECEIPT');
  }, 30_000);

  test('status checks 16h lag overdue, quiet base 0, stale/unknown non-clearing, and mode change 100644->100755 unlanded', () => {
    const { repo, stateRoot } = initBaseRepo();
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'], shared_paths: ['src/**'] },
      limits: { cap_source_lines: 10, gap_warn_slices: 2, sync_hours: 4 },
      member_map: [{ id: 'cli', paths: ['crates/cli/**'] }],
    }));
    writeFileRel(repo, 'crates/cli/run.sh', '#!/bin/sh\necho ok\n');
    commitAll(repo, 'base setup', '2026-12-04T00:00:00Z');

    git(repo, ['checkout', '-q', '-b', 'port/main']);
    // Change ONLY file mode 100644 -> 100755 (identical blob OID!)
    git(repo, ['update-index', '--chmod=+x', 'crates/cli/run.sh']);
    git(repo, ['commit', '-q', '-m', 'mode-only change on trunk'], {
      GIT_AUTHOR_DATE: '2026-12-04T01:00:00Z',
      GIT_COMMITTER_DATE: '2026-12-04T01:00:00Z',
    });

    // Quiet base (base_ahead === 0) passes overdue check even 24h later, while mode change stays unlanded!
    const quiet = runPort(['status', '--base', 'main', '--trunk', 'port/main', '--now', '2026-12-05T10:00:00Z', '--json'], { cwd: repo, stateRoot });
    expect(quiet.status).toBe(0);
    const qj = JSON.parse(quiet.stdout).result;
    expect(qj.base_ahead).toBe(0);
    expect(qj.sync_overdue).toBe(false);
    expect(qj.slices_landed).toBe(0);
    expect(qj.slice_progress[0].landed).toBe(false);
    expect(qj.slice_progress[0].unlanded_paths).toContain('crates/cli/run.sh');
    expect(qj.open_source).toBe('unknown');
    expect(qj.open_cap_cleared).toBe(false);
    expect(qj.ref_freshness).toBe('unknown');

    // --strict-warnings turns warn into exit 1 PORT_STATUS_WARN
    const strict = runPort(['status', '--base', 'main', '--trunk', 'port/main', '--now', '2026-12-05T10:00:00Z', '--strict-warnings'], { cwd: repo, stateRoot });
    expect(strict.status).toBe(1);
    expect(strict.stderr).toContain('PORT_STATUS_WARN');

    // Base advances 16 hours before --now -> exit 1 PORT_SYNC_OVERDUE
    git(repo, ['checkout', '-qf', 'main']);
    writeFileRel(repo, 'src/shared.ts', 'export const VERSION = 2;\n');
    commitAll(repo, 'base drift commit', '2026-12-04T02:00:00Z');
    const overdue = runPort(['status', '--base', 'main', '--trunk', 'port/main', '--now', '2026-12-04T18:00:00Z', '--json'], { cwd: repo, stateRoot });
    expect(overdue.status).toBe(1);
    const oj = JSON.parse(overdue.stdout);
    expect(oj.error.code).toBe('PORT_SYNC_OVERDUE');
    expect(oj.result.sync_lag_hours).toBe(16);
    expect(oj.result.sync_overdue).toBe(true);
  });

  test('sync handles shallow refusal, criss-cross 2-merge-base, checked-out trunk refusal, failed parity rollback, CAS race, and exact-OID push', () => {
    // 1. Depth-2 shallow clone fails PORT_SHALLOW_CLONE
    const origin = initBaseRepo();
    writeFileRel(origin.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
    }));
    commitAll(origin.repo, 'c2');
    writeFileRel(origin.repo, 'c3.txt', '3\n');
    commitAll(origin.repo, 'c3');
    writeFileRel(origin.repo, 'c4.txt', '4\n');
    commitAll(origin.repo, 'c4');
    const shallowDir = makeTempDir('gstack-port-shallow-');
    git(shallowDir, ['clone', '-q', '--depth', '2', `file://${origin.repo}`, '.']);
    const shRes = runPort(['sync', '--dry-run', '--base', 'main', '--trunk', 'main'], { cwd: shallowDir, stateRoot: origin.stateRoot });
    expect(shRes.status).toBe(2);
    expect(shRes.stderr).toContain('PORT_SHALLOW_CLONE');

    // 2. Real criss-cross 2-merge-base fails PORT_MULTI_MERGE_BASE (exit 1)
    const cc = initBaseRepo();
    writeFileRel(cc.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
    }));
    commitAll(cc.repo, 'common');
    git(cc.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(cc.repo, 'crates/t1.rs', 't1\n');
    const t1 = commitAll(cc.repo, 't1');
    git(cc.repo, ['checkout', '-q', 'main']);
    writeFileRel(cc.repo, 'm1.txt', 'm1\n');
    const m1 = commitAll(cc.repo, 'm1');
    // Merge t1 into main AND m1 into port/main -> criss-cross!
    git(cc.repo, ['merge', '-q', '--no-edit', t1]);
    git(cc.repo, ['checkout', '-q', 'port/main']);
    git(cc.repo, ['merge', '-q', '--no-edit', m1]);
    // Add one more commit on main so base isn't ancestor of trunk
    git(cc.repo, ['checkout', '-q', 'main']);
    writeFileRel(cc.repo, 'm2.txt', 'm2\n');
    commitAll(cc.repo, 'm2');
    const ccRes = runPort(['sync', '--dry-run', '--base', 'main', '--trunk', 'port/main', '--json'], { cwd: cc.repo, stateRoot: cc.stateRoot });
    expect(ccRes.status).toBe(1);
    const ccJson = JSON.parse(ccRes.stdout);
    expect(ccJson.error.code).toBe('PORT_MULTI_MERGE_BASE');
    expect(ccJson.result.merge_bases.length).toBeGreaterThan(1);

    // 3. Checked-out trunk refusal, failed-parity preservation, CAS race, and exact-OID push!
    const bare = makeTempDir('gstack-port-bare-');
    git(bare, ['init', '-q', '--bare']);
    const work = initBaseRepo();
    git(work.repo, ['remote', 'add', 'origin', bare]);
    writeFileRel(work.repo, 'scripts/sync-parity.ts', `
import * as fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const mode = process.env.TEST_SYNC_MODE || 'pass';
if (mode === 'fail') { console.error('parity failed'); process.exit(1); }
if (mode === 'race' && process.env.RACE_REPO && process.env.GSTACK_PORT_ARM === 'rust') {
  const repo = process.env.RACE_REPO;
  const old = spawnSync('git', ['rev-parse', 'refs/heads/port/main'], { cwd: repo, encoding: 'utf8', timeout: 10000 }).stdout.trim();
  const tree = spawnSync('git', ['rev-parse', old + '^{tree}'], { cwd: repo, encoding: 'utf8', timeout: 10000 }).stdout.trim();
  const raced = spawnSync('git', ['-c', 'commit.gpgsign=false', 'commit-tree', tree, '-p', old, '-m', 'concurrent race'], {
    cwd: repo, encoding: 'utf8', timeout: 10000,
    env: { ...process.env, GIT_AUTHOR_NAME: 'R', GIT_AUTHOR_EMAIL: 'r@r', GIT_COMMITTER_NAME: 'R', GIT_COMMITTER_EMAIL: 'r@r' },
  }).stdout.trim();
  spawnSync('git', ['update-ref', 'refs/heads/port/main', raced, old], { cwd: repo, timeout: 10000 });
}
console.log(JSON.stringify({ files_executed: ['tests/p.test.ts'], executed_cases: 2, passed_cases: 2, skipped_cases: 0, failed_cases: 0 }));
`);
    writeFileRel(work.repo, 'tests/p.test.ts', 'test("p", () => {});\n');
    writeFileRel(work.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
      arms: { reference_arm: 'ts', port_arms: ['rust'] },
      ci_parity: { globs: ['tests/**/*.test.ts'] },
      commands: {
        parity_test_cmd: { argv: ['bun', 'scripts/sync-parity.ts'] },
        env_passthrough: ['TEST_SYNC_MODE', 'RACE_REPO'],
      },
    }));
    commitAll(work.repo, 'init sync config');
    git(work.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(work.repo, 'crates/a.rs', 'fn a() {}\n');
    const origTrunk = commitAll(work.repo, 'trunk commit');
    git(work.repo, ['checkout', '-q', 'main']);
    writeFileRel(work.repo, 'base_update.txt', 'hello\n');
    commitAll(work.repo, 'base drift');
    git(work.repo, ['push', '-q', 'origin', 'main', 'port/main']);

    // 3a. Failed parity preserves trunk ref
    const failSync = runPort(['sync', '--base', 'main', '--trunk', 'port/main', '--allow-repo-commands', '--json'], {
      cwd: work.repo,
      stateRoot: work.stateRoot,
      env: { TEST_SYNC_MODE: 'fail' },
    });
    expect(failSync.status).toBe(1);
    expect(JSON.parse(failSync.stdout).error.code).toBe('PORT_PARITY_FAILED');
    expect(git(work.repo, ['rev-parse', 'port/main'])).toBe(origTrunk);

    // 3b. Checked-out trunk refused (PORT_TRUNK_CHECKED_OUT, exit 2), prints candidate_sha + git merge --ff-only
    git(work.repo, ['checkout', '-q', 'port/main']);
    const coSync = runPort(['sync', '--base', 'main', '--trunk', 'port/main', '--allow-repo-commands', '--json'], {
      cwd: work.repo,
      stateRoot: work.stateRoot,
    });
    expect(coSync.status).toBe(2);
    const coJson = JSON.parse(coSync.stdout);
    expect(coJson.error.code).toBe('PORT_TRUNK_CHECKED_OUT');
    expect(coJson.result.candidate_sha).toMatch(/^[0-9a-f]{40}$/);
    expect(coJson.result.ff_command).toBe(`git merge --ff-only ${coJson.result.candidate_sha}`);
    expect(git(work.repo, ['rev-parse', 'port/main'])).toBe(origTrunk);
    expect(coJson.result.new_gaps).toBe('skipped');

    // 3c. CAS race when local trunk moves during verification -> PORT_SYNC_RACED (exit 1)
    git(work.repo, ['checkout', '-q', 'main']);
    const raceSync = runPort(['sync', '--base', 'main', '--trunk', 'port/main', '--allow-repo-commands', '--json'], {
      cwd: work.repo,
      stateRoot: work.stateRoot,
      env: { TEST_SYNC_MODE: 'race', RACE_REPO: work.repo },
    });
    expect(raceSync.status).toBe(1);
    const raceJson = JSON.parse(raceSync.stdout);
    expect(raceJson.error.code).toBe('PORT_SYNC_RACED');
    expect(raceJson.result.local_ref_state).toBe('raced');
    // Concurrent commit was NOT overwritten!
    expect(git(work.repo, ['rev-parse', 'port/main'])).not.toBe(raceJson.result.candidate_sha);

    // 3d. Exact-OID --push: local branch has unverified raced commit, remote still at origTrunk -> push sends ONLY verified candidate_sha!
    const localRacedCommit = git(work.repo, ['rev-parse', 'port/main']);
    const pushSync = runPort(['sync', '--base', 'main', '--trunk', 'port/main', '--allow-repo-commands', '--push', '--json'], {
      cwd: work.repo,
      stateRoot: work.stateRoot,
    });
    // Because local branch was raced/moved ahead of remote-tracking ref, push succeeded with verified OID and local CAS reports PORT_SYNC_RACED or updated!
    const pushJson = JSON.parse(pushSync.stdout);
    expect(pushJson.result.push).toBe('pushed');
    expect(pushJson.result.remote_ref_state).toBe('pushed');
    const bareHead = git(bare, ['rev-parse', 'refs/heads/port/main']);
    expect(bareHead).toBe(pushJson.result.candidate_sha);
    expect(bareHead).not.toBe(localRacedCommit);
    expect(git(work.repo, ['rev-parse', 'port/main'])).toBe(localRacedCommit);
    expect(pushJson.result.local_ref_state).toBe('skipped');
  }, 30_000);

  test('audit checks forward vs reverse order equality, stale exit 4, setup_cmd, --resume mismatch, --cleanup safety, and SIGINT grandchild isolation', async () => {
    const { repo, stateRoot } = initBaseRepo();
    writeFileRel(repo, 'crates/math.ts', 'export function add(a: number, b: number) { return a + b; }\nexport function mul(a: number, b: number) { return a * b; }\n');
    writeFileRel(repo, 'tests/math.test.ts', `
import { add, mul } from '../crates/math';
if (add(2, 3) !== 5) { console.error('FAIL tests/math.test.ts failed add'); process.exit(1); }
if (mul(2, 3) !== 6) { console.error('FAIL tests/math.test.ts failed mul'); process.exit(1); }
console.log(JSON.stringify({ files_executed: ['tests/math.test.ts'], executed_cases: 2, passed_cases: 2, skipped_cases: 0, failed_cases: 0 }));
`);
    writeFileRel(repo, '.gstack/mutants.json', JSON.stringify({
      mutants: [
        { id: 'm-add', file: 'crates/math.ts', find: 'return a + b;', replace: 'return a - b;' },
        { id: 'm-mul', file: 'crates/math.ts', find: 'return a * b;', replace: 'return a + b;' },
      ],
    }));
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'main',
      paths: { port_paths: ['crates/**'] },
      arms: { reference_arm: 'ts', port_arms: ['port'] },
      ci_parity: { globs: ['tests/**/*.test.ts'] },
      audit: { mutants_file: '.gstack/mutants.json' },
      commands: {
        setup_cmd: { argv: ['bun', '-e', 'if (process.env.FAIL_SETUP === "1") process.exit(1);'] },
        parity_test_cmd: { argv: ['bun', 'tests/math.test.ts'] },
        env_passthrough: ['FAIL_SETUP'],
      },
    }));
    commitAll(repo, 'audit setup');
    const liveBefore = fs.readFileSync(path.join(repo, 'crates/math.ts'));

    // setup_cmd failure -> PORT_AUDIT_BASELINE_FAILED (exit 3)
    const failSetup = runPort(['audit', '--allow-repo-commands', '--json'], {
      cwd: repo,
      stateRoot,
      env: { FAIL_SETUP: '1' },
    });
    expect(failSetup.status).toBe(3);
    expect(JSON.parse(failSetup.stdout).error.code).toBe('PORT_AUDIT_BASELINE_FAILED');

    // Forward vs reverse order equality
    const fwd = runPort(['audit', '--order', 'forward', '--allow-repo-commands', '--json'], { cwd: repo, stateRoot });
    expect(fwd.status).toBe(0);
    const rev = runPort(['audit', '--order', 'reverse', '--allow-repo-commands', '--json'], { cwd: repo, stateRoot });
    expect(rev.status).toBe(0);
    const fwdJ = JSON.parse(fwd.stdout).result;
    const revJ = JSON.parse(rev.stdout).result;
    expect(fwdJ.caught).toBe(2);
    expect(revJ.caught).toBe(2);
    expect(fwdJ.verdicts.map((v: { id: string; status: string }) => [v.id, v.status]))
      .toEqual(revJ.verdicts.map((v: { id: string; status: string }) => [v.id, v.status]));
    expect(fs.readFileSync(path.join(repo, 'crates/math.ts')).equals(liveBefore)).toBe(true);

    // --resume rejects mismatched inputs (modified file -> different tree_oid) with PORT_AUDIT_RESUME_MISMATCH (exit 2)
    writeFileRel(repo, 'README.md', '# changed tree\n');
    commitAll(repo, 'change tree');
    const badResume = runPort(['audit', '--resume', fwdJ.run_id, '--allow-repo-commands', '--json'], { cwd: repo, stateRoot });
    expect(badResume.status).toBe(2);
    expect(JSON.parse(badResume.stdout).error.code).toBe('PORT_AUDIT_RESUME_MISMATCH');

    // Stale mutant (0 matches + >1 matches) -> exit 4 PORT_AUDIT_INCOMPLETE
    writeFileRel(repo, '.gstack/stale-mutants.json', JSON.stringify({
      mutants: [
        { id: 'm-zero', file: 'crates/math.ts', find: 'NO_SUCH_TEXT', replace: 'x' },
        { id: 'm-multi', file: 'crates/math.ts', find: 'number', replace: 'string' },
      ],
    }));
    const staleRes = runPort(['audit', '--trust', 'worktree', '--mutants-file', '.gstack/stale-mutants.json', '--allow-repo-commands', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(staleRes.status).toBe(4);
    const staleJ = JSON.parse(staleRes.stdout);
    expect(staleJ.error.code).toBe('PORT_AUDIT_INCOMPLETE');
    expect(staleJ.result.stale).toBe(2);
    expect(staleJ.result.reconciled).toBe(true);

    // --cleanup cleans dead PID, skips live PID, and skips unrelated worktree dir
    const prevRoot = process.env.GSTACK_STATE_ROOT;
    const prevHome = process.env.GSTACK_HOME;
    let actualWtParent: string;
    try {
      process.env.GSTACK_STATE_ROOT = stateRoot;
      process.env.GSTACK_HOME = stateRoot;
      actualWtParent = path.join(getPortStateDir(repo), 'audit-wt');
    } finally {
      if (prevRoot === undefined) delete process.env.GSTACK_STATE_ROOT;
      else process.env.GSTACK_STATE_ROOT = prevRoot;
      if (prevHome === undefined) delete process.env.GSTACK_HOME;
      else process.env.GSTACK_HOME = prevHome;
    }

    const commonDir = fs.realpathSync(git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
    const deadDir = path.join(actualWtParent, 'audit-dead');
    const liveDir = path.join(actualWtParent, 'audit-live');
    const unrelatedDir = path.join(actualWtParent, 'unrelated-dir');
    fs.mkdirSync(deadDir, { recursive: true });
    fs.mkdirSync(liveDir, { recursive: true });
    fs.mkdirSync(unrelatedDir, { recursive: true });
    fs.writeFileSync(path.join(deadDir, 'owner.json'), JSON.stringify({ run_id: 'dead-1', pid: 99999999, git_common_dir: commonDir }));
    fs.writeFileSync(path.join(liveDir, 'owner.json'), JSON.stringify({ run_id: 'live-1', pid: process.pid, git_common_dir: commonDir }));

    const cleanRes = runPort(['audit', '--cleanup', '--json'], { cwd: repo, stateRoot });
    expect(cleanRes.status).toBe(0);
    const cj = JSON.parse(cleanRes.stdout).result.cleanup;
    expect(cj.cleaned).toContain('dead-1');
    expect(cj.skipped_live).toContain('live-1');
    expect(cj.skipped_unrelated).toContain('unrelated-dir');
    expect(fs.existsSync(deadDir)).toBe(false);
    expect(fs.existsSync(liveDir)).toBe(true);
    expect(fs.existsSync(unrelatedDir)).toBe(true);

    // POSIX SIGINT with live grandchild holding stdout leaves live tree byte-identical
    if (process.platform !== 'win32') {
      writeFileRel(repo, 'scripts/hang-grandchild.ts', `
import * as fs from 'node:fs';
const src = fs.readFileSync('crates/math.ts', 'utf8');
const isBaseline = src.includes('return a + b;') && src.includes('return a * b;');
if (isBaseline) {
  console.log(JSON.stringify({ files_executed: ['tests/math.test.ts'], executed_cases: 1, passed_cases: 1, skipped_cases: 0, failed_cases: 0 }));
  process.exit(0);
}
const child = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'], { stdout: 'inherit', stderr: 'inherit' });
if (process.env.PID_FILE) fs.writeFileSync(process.env.PID_FILE, String(child.pid));
await child.exited;
`);
      const pidFile = path.join(stateRoot, 'grandchild.pid');
      writeFileRel(repo, '.gstack/port.json', JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'main',
        paths: { port_paths: ['crates/**'] },
        audit: { mutants_file: '.gstack/mutants.json' },
        commands: {
          parity_test_cmd: { argv: ['bun', 'scripts/hang-grandchild.ts'] },
          env_passthrough: ['PID_FILE'],
        },
      }));
      commitAll(repo, 'hang grandchild test');
      const liveSnapshot = fs.readFileSync(path.join(repo, 'crates/math.ts'));

      const proc = Bun.spawn([process.execPath, ...bunIsolationArgs(), PORT_BIN, 'audit', '--allow-repo-commands'], {
        cwd: repo,
        stdout: 'pipe',
        stderr: 'pipe',
        env: buildPortEnv(stateRoot, { PID_FILE: pidFile }),
      });
      const stdoutPromise = new Response(proc.stdout).text().catch(() => '');
      const stderrPromise = new Response(proc.stderr).text().catch(() => '');
      const deadline = Date.now() + 10_000;
      while (!fs.existsSync(pidFile) && proc.exitCode === null && Date.now() < deadline) {
        await Bun.sleep(50);
      }
      if (!fs.existsSync(pidFile)) {
        if (proc.exitCode === null) proc.kill('SIGINT');
        const exitCode = await Promise.race([proc.exited, Bun.sleep(2_000).then(() => null)]);
        if (exitCode === null) proc.kill('SIGKILL');
        const [stdoutText, stderrText] = await Promise.race([
          Promise.all([stdoutPromise, stderrPromise]),
          Bun.sleep(1_000).then(() => ['<stream timed out>', '<stream timed out>'] as const),
        ]);
        throw new Error(
          `grandchild pidFile was not created (exit=${exitCode ?? 'still-running'}):\nstdout: ${stdoutText.trim()}\nstderr: ${stderrText.trim()}`,
        );
      }
      expect(fs.existsSync(pidFile)).toBe(true);
      const gcPid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
      proc.kill('SIGINT');
      await proc.exited;
      await Bun.sleep(150);
      // Verify live checkout is byte-identical and grandchild was killed
      expect(fs.readFileSync(path.join(repo, 'crates/math.ts')).equals(liveSnapshot)).toBe(true);
      let gcAlive = false;
      try { process.kill(gcPid, 0); gcAlive = true; } catch { gcAlive = false; }
      expect(gcAlive).toBe(false);
    }
  }, 45_000);

  test('security: unconditional full-buffer redaction before clipping (with --public-safe OFF) + --no-env-file with explicit base --config', () => {
    // 1. Multiline PEM private key spanning the tail-clipping boundary is withheld BEFORE clipping!
    const pemHeader = ['-----BEGIN', 'RSA PRIVATE', 'KEY-----'].join(' ') + '\n';
    const pemBody = 'MIIEowIBAAKCAQEA' + 'A'.repeat(5000) + '\n';
    const pemFooter = ['-----END', 'RSA PRIVATE', 'KEY-----'].join(' ') + '\n';
    const full = 'ok\n' + pemHeader + pemBody + pemFooter;
    const redacted = redactCompleteOutput(full, false);
    expect(redacted).toBe(REDACTED_WITHHELD);
    const clipped = clipRedactedTail(redacted, 200);
    expect(clipped).toBe(REDACTED_WITHHELD);
    expect(clipped).not.toContain('MIIEowIBAAKCAQEA');

    // 2. End-to-end CLI with --public-safe OFF: adapter prints PEM key spanning tail boundary + fails -> stderr must NOT leak key body!
    const { repo, stateRoot } = initBaseRepo();
    writeFileRel(repo, '.env', 'GSTACK_PORT_DOTENV_SENTINEL=LEAKED_FROM_DOTENV\n');
    writeFileRel(repo, 'base-bunfig.toml', '# base declared bunfig\n');
    writeFileRel(repo, 'scripts/check-env.ts', `
if (process.env.GSTACK_PORT_DOTENV_SENTINEL) {
  console.error('SENTINEL LEAKED: ' + process.env.GSTACK_PORT_DOTENV_SENTINEL);
  process.exit(1);
}
if (process.env.EMIT_PEM === '1') {
  console.error([['-----BEGIN', 'RSA PRIVATE', 'KEY-----'].join(' '), 'MIIEowIBAAKCAQEA' + 'Z'.repeat(5000), ['-----END', 'RSA PRIVATE', 'KEY-----'].join(' ')].join(String.fromCharCode(10)));
  process.exit(1);
}
console.log(JSON.stringify({ files_executed: ['tests/env.test.ts'], executed_cases: 1, passed_cases: 1, skipped_cases: 0, failed_cases: 0 }));
`);
    writeFileRel(repo, 'tests/env.test.ts', 'test("env", () => {});\n');
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
      arms: { reference_arm: 'ts', port_arms: ['rust'] },
      ci_parity: { globs: ['tests/**/*.test.ts'] },
      member_map: [{ id: 'env', paths: ['crates/**'], parity_files: ['tests/env.test.ts'] }],
      commands: {
        parity_test_cmd: {
          argv: ['bun', '--config=base-bunfig.toml', 'scripts/check-env.ts'],
        },
        env_passthrough: ['EMIT_PEM'],
      },
    }));
    commitAll(repo, 'base with bunfig + dotenv');
    git(repo, ['checkout', '-q', '-b', 'slice/env']);
    writeFileRel(repo, 'crates/e.rs', 'fn e() {}\n');
    commitAll(repo, 'slice change');

    // Without --allow-repo-commands -> PORT_COMMANDS_DISABLED with fix containing "ask"
    const noConsent = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--run-parity'], { cwd: repo, stateRoot });
    expect(noConsent.status).toBe(3);
    expect(noConsent.stderr).toContain('PORT_COMMANDS_DISABLED');
    expect(noConsent.stderr.toLowerCase()).toContain('ask');

    // With explicit base --config=base-bunfig.toml, --no-env-file is STILL injected so .env sentinel stays UNSET!
    const isoOk = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--run-parity', '--allow-repo-commands'], { cwd: repo, stateRoot });
    expect(isoOk.status).toBe(0);

    // With --public-safe OFF, PEM key spanning tail boundary is withheld completely!
    const pemFail = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--run-parity', '--allow-repo-commands', '--json'], {
      cwd: repo,
      stateRoot,
      env: { EMIT_PEM: '1' },
    });
    expect(pemFail.status).toBe(1);
    expect(pemFail.stdout).not.toContain('MIIEowIBAAKCAQEA');
    expect(pemFail.stderr).not.toContain('MIIEowIBAAKCAQEA');
    expect(pemFail.stdout).toContain(REDACTED_WITHHELD);

    // Output cap exceeded (--max-output-bytes 1024) -> exit 4 PORT_ADAPTER_OUTPUT_CAP
    const capFail = runPort([
      'check-slice', '--base', 'main', '--head', 'HEAD', '--run-parity', '--allow-repo-commands',
      '--max-output-bytes', '1024', '--json',
    ], {
      cwd: repo,
      stateRoot,
      env: { EMIT_PEM: '1' },
    });
    expect(capFail.status).toBe(4);
    expect(JSON.parse(capFail.stdout).error.code).toBe('PORT_ADAPTER_OUTPUT_CAP');
  }, 15_000);

  test('sync sorts conflicts across 5 risk tiers with side_effects=none and diffs base-delta gap_cmd rows', () => {
    // 1. 5-tier conflict ordering (Tier 1 shared -> Tier 3 port -> Tier 5 other)
    const cRepo = initBaseRepo();
    writeFileRel(cRepo.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'], shared_paths: ['src/**'] },
    }));
    writeFileRel(cRepo.repo, 'crates/p.rs', 'base\n');
    writeFileRel(cRepo.repo, 'docs.txt', 'base\n');
    commitAll(cRepo.repo, 'common');

    git(cRepo.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(cRepo.repo, 'src/shared.ts', 'trunk shared\n');
    writeFileRel(cRepo.repo, 'crates/p.rs', 'trunk port\n');
    writeFileRel(cRepo.repo, 'docs.txt', 'trunk doc\n');
    commitAll(cRepo.repo, 'trunk edits');

    git(cRepo.repo, ['checkout', '-q', 'main']);
    writeFileRel(cRepo.repo, 'src/shared.ts', 'base shared\n');
    writeFileRel(cRepo.repo, 'crates/p.rs', 'base port\n');
    writeFileRel(cRepo.repo, 'docs.txt', 'base doc\n');
    commitAll(cRepo.repo, 'base edits');

    const conf = runPort(['sync', '--dry-run', '--base', 'main', '--trunk', 'port/main', '--json'], {
      cwd: cRepo.repo,
      stateRoot: cRepo.stateRoot,
    });
    expect(conf.status).toBe(1);
    const cj = JSON.parse(conf.stdout);
    expect(cj.error.code).toBe('PORT_SYNC_CONFLICTS');
    expect(cj.error.side_effects).toBe('none');
    expect(cj.result.conflicts.map((c: { tier: number; path: string }) => [c.tier, c.path])).toEqual([
      [1, 'src/shared.ts'],
      [3, 'crates/p.rs'],
      [5, 'docs.txt'],
    ]);
    // Live working tree untouched
    expect(git(cRepo.repo, ['status', '--porcelain'])).toBe('');

    // 2. sync with gap_cmd distinguishes new_gaps=1 from new_gaps=skipped
    const gRepo = initBaseRepo();
    writeFileRel(gRepo.repo, 'scripts/gap-scan.ts', `
import * as fs from 'node:fs';
console.log('path\tsymbol\tmember\tcallee\tcount\tstatus');
if (fs.existsSync('src/new_refused.ts')) {
  console.log('src/new_refused.ts\tfetchRaw\treads\trawQuery\t1\trefused');
}
`);
    writeFileRel(gRepo.repo, 'scripts/ok-parity.ts', `
console.log(JSON.stringify({ files_executed: ['tests/p.test.ts'], executed_cases: 1, passed_cases: 1, skipped_cases: 0, failed_cases: 0 }));
`);
    writeFileRel(gRepo.repo, 'tests/p.test.ts', 'test("p", () => {});\n');
    writeFileRel(gRepo.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
      arms: { reference_arm: 'ts', port_arms: ['rust'] },
      ci_parity: { globs: ['tests/**/*.test.ts'] },
      commands: {
        parity_test_cmd: { argv: ['bun', 'scripts/ok-parity.ts'] },
        gap_cmd: { argv: ['bun', 'scripts/gap-scan.ts'] },
      },
    }));
    commitAll(gRepo.repo, 'gap sync base');
    git(gRepo.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(gRepo.repo, 'crates/x.rs', 'fn x() {}\n');
    commitAll(gRepo.repo, 'trunk work');
    git(gRepo.repo, ['checkout', '-q', 'main']);
    writeFileRel(gRepo.repo, 'src/new_refused.ts', 'export const r = 1;\n');
    commitAll(gRepo.repo, 'base adds refused call');

    const gSync = runPort(['sync', '--base', 'main', '--trunk', 'port/main', '--allow-repo-commands', '--json'], {
      cwd: gRepo.repo,
      stateRoot: gRepo.stateRoot,
    });
    expect(gSync.status).toBe(0);
    const gj = JSON.parse(gSync.stdout).result;
    expect(gj.local_ref_state).toBe('updated');
    expect(gj.new_gaps).toBe(1);
    expect(gj.gap_diff.added[0].callee).toBe('rawQuery');
  }, 15_000);

  test('plan warns on base/worktree drift and falls back to dep_order=partial_no_exec when deps_cmd lacks consent; audit --list works offline', () => {
    const { repo, stateRoot } = initBaseRepo();
    writeFileRel(repo, '.gstack/mutants.json', JSON.stringify({
      mutants: [{ id: 'm1', file: 'crates/a.rs', find: 'a', replace: 'b', description: 'flip a' }],
    }));
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
      audit: { mutants_file: '.gstack/mutants.json' },
      commands: { deps_cmd: { argv: ['bun', '-e', 'console.log("{}")'] } },
    }));
    commitAll(repo, 'base cfg');
    git(repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(repo, 'crates/a.rs', 'fn a() {}\n');
    commitAll(repo, 'trunk code');

    // Modify worktree config locally without committing -> stderr warns naming --trust worktree
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
      limits: { cap_source_lines: 999 },
    }));
    const p = runPort(['plan', '--base', 'main', '--trunk', 'port/main', '--json'], { cwd: repo, stateRoot });
    expect(p.status).toBe(0);
    expect(p.stderr).toContain('--trust worktree');
    expect(JSON.parse(p.stdout).result.dep_order).toBe('partial_no_exec');

    const listed = runPort(['audit', '--list', '--json'], { cwd: repo, stateRoot });
    expect(listed.status).toBe(0);
    expect(JSON.parse(listed.stdout).result.listed[0].id).toBe('m1');
  });

  test('parseParityTestSummary fails closed on zero-test and unrecognized exit-0 outputs', () => {
    for (const out of [
      '  0 passing (2ms)',
      '0 passed in 0.01s',
      'Tests: 0 passed, 0 total',
      'running 0 tests',
      'collected 0 items',
      'hello world',
      '',
    ]) {
      const s = parseParityTestSummary(Buffer.from(out), 0, ['tests/a.test.ts']);
      expect(s.executedCases).toBe(0);
      expect(s.passedCases).toBe(0);
    }
    const mocha = parseParityTestSummary(Buffer.from('  3 passing (12ms)\n'), 0, ['tests/a.test.ts']);
    expect(mocha.executedCases).toBe(3);
    expect(mocha.passedCases).toBe(3);
    const cargo = parseParityTestSummary(Buffer.from('test result: ok. 5 passed; 0 failed; 1 ignored; 0 measured\n'), 0, ['tests/a.test.ts']);
    expect(cargo.executedCases).toBe(6);
    expect(cargo.passedCases).toBe(5);
    expect(cargo.skippedCases).toBe(1);
    // bun test writes counts to stderr while stdout only has the banner
    const bunStderr = parseParityTestSummary(
      Buffer.from('bun test v1.4.4 (38afee6c8)\n'),
      0,
      ['tests/a.test.ts'],
      Buffer.from(' 2 pass\n 0 fail\nRan 2 tests across 1 file. [4ms]\n'),
    );
    expect(bunStderr.executedCases).toBe(2);
    expect(bunStderr.passedCases).toBe(2);
    // go test: nonverbose package ok fails closed (hides all-skipped packages); verbose -v reports case-level pass/skip
    const goNonVerbose = parseParityTestSummary(Buffer.from('ok  \texample.com/pkg\t0.004s\n'), 0, ['pkg/a_test.go']);
    expect(goNonVerbose.executedCases).toBe(0);
    const goVerboseOk = parseParityTestSummary(
      Buffer.from('=== RUN   TestA\n--- PASS: TestA (0.00s)\nok  \texample.com/pkg\t0.004s\n'),
      0,
      ['pkg/a_test.go'],
    );
    expect(goVerboseOk.executedCases).toBe(1);
    expect(goVerboseOk.passedCases).toBe(1);
    const goVerboseSkip = parseParityTestSummary(
      Buffer.from('=== RUN   TestA\n--- SKIP: TestA (0.00s)\nok  \texample.com/pkg\t0.004s\n'),
      0,
      ['pkg/a_test.go'],
    );
    expect(goVerboseSkip.executedCases).toBe(1);
    expect(goVerboseSkip.passedCases).toBe(0);
    expect(goVerboseSkip.skippedCases).toBe(1);
    const goNone = parseParityTestSummary(Buffer.from('?   \texample.com/pkg\t[no test files]\n'), 0, ['pkg/a_test.go']);
    expect(goNone.executedCases).toBe(0);
    // jest single-line PASS fallback
    const jestPass = parseParityTestSummary(Buffer.from(''), 0, ['src/a.test.ts'], Buffer.from('PASS src/a.test.ts\n'));
    expect(jestPass.executedCases).toBe(1);
    expect(jestPass.passedCases).toBe(1);
    // Windows backslash + CRLF file header normalization
    const winBun = parseParityTestSummary(
      Buffer.from('bun test v1.4.4\r\n'),
      0,
      ['tests/parser.test.ts'],
      Buffer.from('tests\\parser.test.ts:\r\n(pass) parses [1ms]\r\n\r\n 1 pass\r\n 0 fail\r\n'),
    );
    expect(winBun.filesExecuted).toEqual(['tests/parser.test.ts']);
    expect(winBun.passedCases).toBe(1);
    // Multi-binary cargo test sums ignored/skipped across all test result lines
    const multiCargo = parseParityTestSummary(
      Buffer.from('test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured\ntest result: ok. 2 passed; 0 failed; 4 ignored; 0 measured\n'),
      0,
      ['tests/parity.rs'],
    );
    expect(multiCargo.passedCases).toBe(6);
    expect(multiCargo.skippedCases).toBe(4);
    expect(multiCargo.executedCases).toBe(10);
    // Bun test name containing "0 skipped" does not shadow the real summary counts
    const bunNameShadow = parseParityTestSummary(
      Buffer.from(''),
      0,
      ['tests/a.test.ts'],
      Buffer.from('(pass) handles 0 skipped frames [1ms]\n 1 pass\n 3 skip\n 0 fail\n'),
    );
    expect(bunNameShadow.passedCases).toBe(1);
    expect(bunNameShadow.skippedCases).toBe(3);
  });

  test('status scheduled-workflow smoke test resolves origin/<trunk> without a local trunk branch', () => {
    const upstream = initBaseRepo();
    writeFileRel(upstream.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
    }));
    commitAll(upstream.repo, 'base cfg');
    git(upstream.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(upstream.repo, 'crates/lib.rs', 'pub fn x() -> i32 { 1 }\n');
    commitAll(upstream.repo, 'trunk work');
    git(upstream.repo, ['checkout', '-q', 'main']);

    // Clone only default branch (no local port/main branch, matching Actions checkout)
    const cloneParent = makeTempDir('gstack-port-sched-');
    const cloneDir = path.join(cloneParent, 'clone');
    const stateRoot = makeTempDir('gstack-port-sched-state-');
    git(cloneParent, ['clone', '-q', upstream.repo, cloneDir]);
    git(cloneDir, ['fetch', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main']);
    git(cloneDir, ['fetch', '--no-tags', 'origin', '+refs/heads/port/main:refs/remotes/origin/port/main']);

    // 1. Explicit --trunk origin/port/main (exact scheduled workflow invocation)
    const explicit = runPort(['status', '--ci', '--base', 'origin/main', '--trunk', 'origin/port/main', '--public-safe', '--json'], {
      cwd: cloneDir,
      stateRoot,
      env: { GITHUB_ACTIONS: 'true' },
    });
    expect(explicit.status).toBe(0);
    const expJ = JSON.parse(explicit.stdout);
    expect(['pass', 'warn']).toContain(expJ.result.overall_status);
    expect(expJ.result.trunk_ahead).toBe(1);

    // 2. Implicit fallback to origin/port/main when --trunk is omitted
    const fallback = runPort(['status', '--ci', '--base', 'origin/main', '--public-safe', '--json'], {
      cwd: cloneDir,
      stateRoot,
      env: { GITHUB_ACTIONS: 'true' },
    });
    expect(fallback.status).toBe(0);
    const fbJ = JSON.parse(fallback.stdout);
    expect(fbJ.refs.trunk).toBe('origin/port/main');
    expect(fbJ.result.trunk_ahead).toBe(1);
  });

  test('check-slice enforces strict-slice isolation and honors member_map.strict', () => {
    const { repo, stateRoot } = initBaseRepo();
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'], lockfile_globs: ['Cargo.lock'] },
      member_map: [
        { id: 'auth', paths: ['crates/auth/**'], strict: true },
        { id: 'math', paths: ['crates/math/**'] },
      ],
    }));
    commitAll(repo, 'base cfg');

    // Mixing strict member (auth) or lockfile with non-strict port source (math) fails PORT_SLICE_STRICT_MIXED
    git(repo, ['checkout', '-q', '-b', 'slice/mixed']);
    writeFileRel(repo, 'crates/math/add.rs', 'pub fn add() {}\n');
    writeFileRel(repo, 'crates/auth/token.rs', 'pub fn tok() {}\n');
    commitAll(repo, 'mixed strict + non-strict');
    const mixed = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: repo, stateRoot });
    expect(mixed.status).toBe(1);
    const mixedJ = JSON.parse(mixed.stdout);
    expect(mixedJ.error.code).toBe('PORT_SLICE_STRICT_MIXED');
    expect(mixedJ.result.strict).toBe(true);
    expect(mixedJ.result.strict_paths).toContain('crates/auth/token.rs');

    // Dedicated strict-only slice passes with strict: true
    git(repo, ['checkout', '-q', 'main']);
    git(repo, ['checkout', '-q', '-b', 'slice/strict-only']);
    writeFileRel(repo, 'crates/auth/token.rs', 'pub fn tok() {}\n');
    writeFileRel(repo, 'Cargo.lock', '# lock\n');
    commitAll(repo, 'dedicated strict slice');
    const dedicated = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: repo, stateRoot });
    expect(dedicated.status).toBe(0);
    const dedJ = JSON.parse(dedicated.stdout);
    expect(dedJ.result.strict).toBe(true);
    expect(dedJ.result.strict_paths).toEqual(['Cargo.lock', 'crates/auth/token.rs']);

    // Mixing Cargo.lock with non-strict port source fails PORT_SLICE_STRICT_MIXED
    git(repo, ['checkout', '-q', 'main']);
    git(repo, ['checkout', '-q', '-b', 'slice/lock-mixed']);
    writeFileRel(repo, 'crates/math/add.rs', 'pub fn add() {}\n');
    writeFileRel(repo, 'Cargo.lock', '# lock\n');
    commitAll(repo, 'mixed lockfile + port source');
    const lockMixed = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: repo, stateRoot });
    expect(lockMixed.status).toBe(1);
    expect(JSON.parse(lockMixed.stdout).error.code).toBe('PORT_SLICE_STRICT_MIXED');

    // Plan splits a member containing both a migration and normal source into two slices that EACH pass check-slice
    const dbRepo = initBaseRepo();
    writeFileRel(dbRepo.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
      member_map: [{ id: 'db', paths: ['crates/db/**'] }],
    }));
    commitAll(dbRepo.repo, 'base cfg');
    git(dbRepo.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(dbRepo.repo, 'crates/db/migrations/m001.rs', 'pub const MIG: &str = "CREATE TABLE t(id INT)";\n');
    writeFileRel(dbRepo.repo, 'crates/db/src/lib.rs', 'pub fn query() -> i32 { 1 }\n');
    commitAll(dbRepo.repo, 'db migration + source');

    const dbPlan = runPort(['plan', '--base', 'main', '--trunk', 'port/main', '--json'], { cwd: dbRepo.repo, stateRoot: dbRepo.stateRoot });
    expect(dbPlan.status).toBe(0);
    const dbSlices = JSON.parse(dbPlan.stdout).result.slices as Array<{ id: string; files: string[]; strict: boolean }>;
    expect(dbSlices.length).toBe(2);
    expect(dbSlices.filter((s) => s.strict).length).toBe(1);
    for (const sl of dbSlices) {
      git(dbRepo.repo, ['checkout', '-q', 'main']);
      git(dbRepo.repo, ['checkout', '-q', '-b', `cut/${sl.id}`]);
      git(dbRepo.repo, ['restore', '--source=port/main', '--staged', '--worktree', '--', ...sl.files]);
      commitAll(dbRepo.repo, `cut ${sl.id}`);
      const chk = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: dbRepo.repo, stateRoot: dbRepo.stateRoot });
      expect(chk.status).toBe(0);
    }

    // Mixing migration + source on one branch fails PORT_SLICE_STRICT_MIXED
    git(dbRepo.repo, ['checkout', '-q', 'main']);
    git(dbRepo.repo, ['checkout', '-q', '-b', 'cut/mixed-mig']);
    git(dbRepo.repo, ['restore', '--source=port/main', '--staged', '--worktree', '--', 'crates/db/migrations/m001.rs', 'crates/db/src/lib.rs']);
    commitAll(dbRepo.repo, 'mixed migration + source');
    const migMixed = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: dbRepo.repo, stateRoot: dbRepo.stateRoot });
    expect(migMixed.status).toBe(1);
    expect(JSON.parse(migMixed.stdout).error.code).toBe('PORT_SLICE_STRICT_MIXED');

    // Rename from excluded fixture path into port_paths counts full blob lines against cap (no 0-line bypass)
    const renRepo = initBaseRepo();
    writeFileRel(renRepo.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'], fixture_globs: ['fixtures/**'] },
      limits: { cap_source_lines: 10 },
    }));
    writeFileRel(renRepo.repo, 'fixtures/big.rs', linesOf('fn x() {}', 25));
    commitAll(renRepo.repo, 'base with big fixture');
    git(renRepo.repo, ['checkout', '-q', '-b', 'slice/rename-bypass']);
    fs.mkdirSync(path.join(renRepo.repo, 'crates'), { recursive: true });
    git(renRepo.repo, ['mv', 'fixtures/big.rs', 'crates/big.rs']);
    commitAll(renRepo.repo, 'move fixture into port_paths');
    const renChk = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: renRepo.repo, stateRoot: renRepo.stateRoot });
    expect(renChk.status).toBe(1);
    const renJ = JSON.parse(renChk.stdout);
    expect(renJ.error.code).toBe('PORT_SLICE_OVERSIZED');
    expect(renJ.result.source_lines).toBe(25);
  }, 30_000);

  test('audit classifies compile failures (without build_cmd) and signal kills as unbuildable, not caught', () => {
    const { repo, stateRoot } = initBaseRepo();
    writeFileRel(repo, 'crates/m.ts', 'export const ok = 1;\n');
    writeFileRel(repo, 'tests/m.test.ts', `
import * as fs from 'node:fs';
const s = fs.readFileSync('crates/m.ts', 'utf8');
if (s.includes('COMPILE_BREAK')) {
  console.error('SyntaxError: Unexpected token');
  process.exit(1);
}
if (s.includes('SIGNAL_CRASH') && process.platform !== 'win32') {
  process.kill(process.pid, 'SIGKILL');
}
console.log(JSON.stringify({ files_executed: ['tests/m.test.ts'], executed_cases: 1, passed_cases: 1, skipped_cases: 0, failed_cases: 0 }));
`);
    const mutants = [
      { id: 'compile-err', file: 'crates/m.ts', find: 'ok = 1', replace: 'COMPILE_BREAK = 1' },
      ...(process.platform !== 'win32' ? [{ id: 'sig-kill', file: 'crates/m.ts', find: 'ok = 1', replace: 'SIGNAL_CRASH = 1' }] : []),
    ];
    writeFileRel(repo, '.gstack/mutants.json', JSON.stringify({ mutants }));
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
      ci_parity: { globs: ['tests/**/*.test.ts'] },
      audit: { mutants_file: '.gstack/mutants.json' },
      commands: { parity_test_cmd: { argv: ['bun', 'tests/m.test.ts'] } },
    }));
    commitAll(repo, 'audit unbuildable repo');

    const res = runPort(['audit', '--allow-repo-commands', '--json'], { cwd: repo, stateRoot });
    expect(res.status).toBe(4); // reachable === 0 -> PORT_AUDIT_INCOMPLETE
    const j = JSON.parse(res.stdout);
    expect(j.error.code).toBe('PORT_AUDIT_INCOMPLETE');
    expect(j.result.caught).toBe(0);
    expect(j.result.unbuildable).toBe(mutants.length);

    // Real bun test parity_test_cmd: check-slice --run-parity passes, and audit counts BOTH runtime SyntaxError and SIGSEGV as caught!
    const realRepo = initBaseRepo();
    writeFileRel(realRepo.repo, 'crates/parser.ts', 'export function parseVal(): number { return JSON.parse(\'{"v":42}\').v; }\n');
    writeFileRel(realRepo.repo, 'tests/parser.test.ts', `
import { expect, test } from 'bun:test';
import { parseVal } from '../crates/parser';
test('parses valid json', () => {
  expect(parseVal()).toBe(42);
});
`);
    const realMutants = [
      { id: 'runtime-syntax', file: 'crates/parser.ts', find: '{"v":42}', replace: '{bad json' },
      ...(process.platform !== 'win32'
        ? [{
            id: 'native-segv',
            file: 'crates/parser.ts',
            find: 'return JSON.parse(\'{"v":42}\').v;',
            replace: 'if (process.platform === "linux") { try { const { dlopen, FFIType } = require("bun:ffi"); dlopen("libc.so.6", { prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 } }).symbols.prctl(4, 0, 0, 0, 0); } catch {} } process.kill(process.pid, "SIGSEGV"); return 0;',
          }]
        : []),
    ];
    writeFileRel(realRepo.repo, '.gstack/mutants.json', JSON.stringify({ mutants: realMutants }));
    writeFileRel(realRepo.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'], test_globs: ['tests/**'] },
      ci_parity: { globs: ['tests/**/*.test.ts'], require_per_slice: true },
      member_map: [{ id: 'parser', paths: ['crates/**'], parity_files: ['tests/parser.test.ts'] }],
      audit: { mutants_file: '.gstack/mutants.json' },
      commands: { parity_test_cmd: { argv: ['bun', 'test', '{files}'] } },
    }));
    commitAll(realRepo.repo, 'base real bun test repo');

    // 1. check-slice --run-parity passes with real bun test (counts on stderr)
    git(realRepo.repo, ['checkout', '-q', '-b', 'slice/parser']);
    writeFileRel(realRepo.repo, 'crates/parser.ts', 'export function parseVal(): number { const n = JSON.parse(\'{"v":42}\').v; return n; }\n');
    commitAll(realRepo.repo, 'slice change');
    const realChk = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--run-parity', '--allow-repo-commands', '--json'], {
      cwd: realRepo.repo,
      stateRoot: realRepo.stateRoot,
    });
    expect(realChk.status).toBe(0);
    const realChkJ = JSON.parse(realChk.stdout).result;
    expect(realChkJ.parity_executed).toBe(true);
    expect(realChkJ.arm_results[0].executed_cases).toBeGreaterThan(0);

    // 2. audit with real bun test counts runtime SyntaxError and SIGSEGV as caught (0 unbuildable, exit 0)
    git(realRepo.repo, ['checkout', '-q', 'main']);
    const realAud = runPort(['audit', '--allow-repo-commands', '--json'], {
      cwd: realRepo.repo,
      stateRoot: realRepo.stateRoot,
    });
    expect(realAud.status).toBe(0);
    const realAudJ = JSON.parse(realAud.stdout).result;
    expect(realAudJ.caught).toBe(realMutants.length);
    expect(realAudJ.unbuildable).toBe(0);

    // 3. status --open-source local_branches excludes port/main trunk itself
    git(realRepo.repo, ['branch', 'port/main']);
    const stLocal = runPort(['status', '--base', 'main', '--trunk', 'port/main', '--open-source', 'local_branches', '--json'], {
      cwd: realRepo.repo,
      stateRoot: realRepo.stateRoot,
    });
    expect(stLocal.status).toBe(0);
    // Only slice/parser counts (not port/main!)
    expect(JSON.parse(stLocal.stdout).result.open_slices).toBe(1);

    // 4. audit rejects a patch mutant touching another file outside mutant.file without polluting worktree
    writeFileRel(realRepo.repo, 'crates/other.ts', 'export const y = 1;\n');
    const badPatch = [
      '--- a/crates/parser.ts',
      '+++ b/crates/parser.ts',
      '@@ -1 +1 @@',
      '-export function parseVal(): number { return JSON.parse(\'{"v":42}\').v; }',
      '+export function parseVal(): number { return 0; }',
      '--- a/crates/other.ts',
      '+++ b/crates/other.ts',
      '@@ -1 +1 @@',
      '-export const y = 1;',
      '+export const y = 2;',
      '',
    ].join('\n');
    writeFileRel(realRepo.repo, '.gstack/bad-patch.json', JSON.stringify({
      mutants: [{ id: 'multi-file-patch', file: 'crates/parser.ts', patch: badPatch }],
    }));
    const badPatchRes = runPort(['audit', '--trust', 'worktree', '--mutants-file', '.gstack/bad-patch.json', '--allow-repo-commands', '--json'], {
      cwd: realRepo.repo,
      stateRoot: realRepo.stateRoot,
    });
    expect(badPatchRes.status).toBe(4);
    expect(JSON.parse(badPatchRes.stdout).result.stale).toBe(1);
  }, 30_000);

  test('sync --push preserves unpushed local commits, checks parity coverage and clean tree, and rejects --dry-run --materialize-conflicts', () => {
    const bareDir = makeTempDir('gstack-port-sync-bare-');
    git(bareDir, ['init', '--bare', '-q']);
    const { repo, stateRoot } = initBaseRepo();
    writeFileRel(repo, 'tests/a.test.ts', 'export const a = 1;\n');
    writeFileRel(repo, 'tests/b.test.ts', 'export const b = 1;\n');
    writeFileRel(repo, 'crates/lib.rs', 'pub fn v() -> i32 { 1 }\n');
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
      arms: { reference_arm: 'ts', port_arms: ['rust'] },
      ci_parity: { globs: ['tests/*.test.ts'], require_per_slice: true },
      commands: {
        parity_test_cmd: {
          argv: ['bun', '-e', 'for (const f of process.argv.slice(1)) console.log(f + ":"); console.log("2 pass"); console.log("0 fail");', '{files}'],
        },
      },
    }));
    commitAll(repo, 'base sync setup');
    git(repo, ['remote', 'add', 'origin', bareDir]);
    git(repo, ['push', '-q', 'origin', 'main']);
    git(repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(repo, 'crates/port.rs', 'pub fn p() -> i32 { 2 }\n');
    commitAll(repo, 'remote trunk commit');
    git(repo, ['push', '-q', 'origin', 'port/main']);

    // Add an unpushed local commit on refs/heads/port/main
    writeFileRel(repo, 'crates/local_unpushed.rs', 'pub fn keep_me() -> i32 { 99 }\n');
    commitAll(repo, 'unpushed local trunk work');
    const localUnpushedSha = git(repo, ['rev-parse', 'refs/heads/port/main']);

    // Advance main on origin while staying on main (port/main not checked out)
    git(repo, ['checkout', '-q', 'main']);
    writeFileRel(repo, 'src/base_new.ts', 'export const fresh = true;\n');
    commitAll(repo, 'base advance');
    git(repo, ['push', '-q', 'origin', 'main']);
    git(repo, ['fetch', '-q', 'origin']);

    // 1. sync --push pushes merged remote trunk, NEVER drops unpushed local port/main commit
    const pushRes = runPort(['sync', '--push', '--allow-repo-commands', '--json'], { cwd: repo, stateRoot });
    expect(pushRes.status).toBe(0);
    const pushJ = JSON.parse(pushRes.stdout).result;
    expect(pushJ.remote_ref_state).toBe('pushed');
    expect(pushJ.local_ref_state).toBe('skipped');
    expect(pushJ.ff_command).toContain('rebase');
    expect(git(repo, ['rev-parse', 'refs/heads/port/main'])).toBe(localUnpushedSha);

    // 2. --dry-run --materialize-conflicts rejected with PORT_USAGE
    const badCombo = runPort(['sync', '--dry-run', '--materialize-conflicts', '--json'], { cwd: repo, stateRoot });
    expect(badCombo.status).toBe(2);
    expect(JSON.parse(badCombo.stdout).error.code).toBe('PORT_USAGE');

    // 3. Missing declared member_map parity_file fails closed in sync
    const badDecl = initBaseRepo();
    writeFileRel(badDecl.repo, 'tests/a.test.ts', 'export const a = 1;\n');
    writeFileRel(badDecl.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
      arms: { reference_arm: 'ts', port_arms: ['rust'] },
      ci_parity: { globs: ['tests/*.test.ts'], require_per_slice: true },
      member_map: [{ id: 'core', paths: ['crates/**'], parity_files: ['tests/missing.test.ts'] }],
      commands: { parity_test_cmd: { argv: ['bun', '-e', 'console.log("1 pass"); console.log("0 fail");'] } },
    }));
    commitAll(badDecl.repo, 'base');
    git(badDecl.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(badDecl.repo, 'crates/x.rs', 'pub fn x() {}\n');
    commitAll(badDecl.repo, 'trunk');
    git(badDecl.repo, ['checkout', '-q', 'main']);
    writeFileRel(badDecl.repo, 'src/y.ts', 'export const y = 1;\n');
    commitAll(badDecl.repo, 'base 2');
    const declRes = runPort(['sync', '--allow-repo-commands', '--json'], { cwd: badDecl.repo, stateRoot: badDecl.stateRoot });
    expect(declRes.status).toBe(1);
    expect(JSON.parse(declRes.stdout).error.code).toBe('PORT_SLICE_MISSING_PARITY');

    // 4. Sync rejects parity runner omitting one requested parity file
    writeFileRel(badDecl.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
      arms: { reference_arm: 'ts', port_arms: ['rust'] },
      ci_parity: { globs: ['tests/*.test.ts'], require_per_slice: true },
      commands: { parity_test_cmd: { argv: ['bun', '-e', 'console.log("tests/a.test.ts:"); console.log("1 pass"); console.log("0 fail");'] } },
    }));
    writeFileRel(badDecl.repo, 'tests/b.test.ts', 'export const b = 2;\n');
    commitAll(badDecl.repo, 'two parity files, runner omits b');
    const omitRes = runPort(['sync', '--allow-repo-commands', '--json'], { cwd: badDecl.repo, stateRoot: badDecl.stateRoot });
    expect(omitRes.status).toBe(1);
    const omitJ = JSON.parse(omitRes.stdout);
    expect(omitJ.error.code).toBe('PORT_PARITY_FAILED');
    expect(omitJ.result.arm_results[0].detail).toContain('missing parity files: tests/b.test.ts');

    // 5. Sync rejects parity runner mutating tracked files in candidate worktree
    writeFileRel(badDecl.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
      arms: { reference_arm: 'ts', port_arms: ['rust'] },
      ci_parity: { globs: ['tests/*.test.ts'], require_per_slice: true },
      commands: {
        parity_test_cmd: {
          argv: [
            'bun',
            '-e',
            'require("fs").writeFileSync("crates/x.rs","mutated"); for (const f of process.argv.slice(1)) console.log(f + ":"); console.log("2 pass"); console.log("0 fail");',
            '{files}',
          ],
        },
      },
    }));
    commitAll(badDecl.repo, 'mutating parity runner');
    const mutRes = runPort(['sync', '--allow-repo-commands', '--json'], { cwd: badDecl.repo, stateRoot: badDecl.stateRoot });
    expect(mutRes.status).toBe(2);
    expect(JSON.parse(mutRes.stdout).error.code).toBe('PORT_UNTRUSTED_RECEIPT');
  }, 30_000);

  test('glob braces/negation, colocated init-config detect, plan rename/binary/member-test carry, landed status gap, and private-repo CI template auth', () => {
    // 1. Glob brace wildcard expansion + [!a] negation
    expect(globMatch('src/foo.test.ts', 'src/{*.test.ts,*.spec.ts}')).toBe(true);
    expect(globMatch('src/bar.spec.ts', 'src/{*.test.ts,*.spec.ts}')).toBe(true);
    expect(globMatch('src/app.ts', 'src/{*.test.ts,*.spec.ts}')).toBe(false);
    expect(globMatch('b.ts', '[!a].ts')).toBe(true);
    expect(globMatch('a.ts', '[!a].ts')).toBe(false);

    // 2. Invalid glob rejected at config load with PORT_CONFIG_INVALID
    const badGlobRepo = initBaseRepo();
    writeFileRel(badGlobRepo.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/[z-a]'] },
    }));
    commitAll(badGlobRepo.repo, 'bad glob config');
    const badGlobRes = runPort(['plan', '--json'], { cwd: badGlobRepo.repo, stateRoot: badGlobRepo.stateRoot });
    expect(badGlobRes.status).toBe(2);
    expect(JSON.parse(badGlobRes.stdout).error.code).toBe('PORT_CONFIG_INVALID');

    // 3. init-config --detect scopes colocated tests to **/*.test.*, never src/**
    const detRepo = initBaseRepo();
    writeFileRel(detRepo.repo, '.github/workflows/ci.yml', 'name: ci\n');
    commitAll(detRepo.repo, 'wf');
    git(detRepo.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(detRepo.repo, 'src/core.ts', 'export const a = 1;\nexport const b = 2;\n');
    writeFileRel(detRepo.repo, 'src/core.test.ts', 'export const t = 1;\n');
    commitAll(detRepo.repo, 'colocated src + test');
    const detRes = runPort(['init-config', '--detect', '--base', 'main', '--trunk', 'port/main', '--json'], {
      cwd: detRepo.repo,
      stateRoot: detRepo.stateRoot,
    });
    expect(detRes.status).toBe(0);
    const detCfg = JSON.parse(detRes.stdout).result.config;
    expect(detCfg.paths.port_paths).toEqual(['src/**']);
    expect(detCfg.ci_parity.globs).toEqual(['src/**/*.test.*']);
    expect(detCfg.ci_parity.globs).not.toContain('src/**');

    // 4. plan: rename puts oldPath in deleted_files, pins 40-char trunkSha in cut_commands, carries member tests without charging cap_source_lines
    const planRepo = initBaseRepo();
    writeFileRel(planRepo.repo, 'crates/old.rs', 'pub fn old() -> i32 { 1 }\n');
    writeFileRel(planRepo.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: {
        port_paths: ['crates/**'],
        port_named_globs: ['extra/**'],
        test_globs: ['**/*_test.rs'],
      },
      limits: { cap_source_lines: 10 },
      member_map: [{ id: 'core', paths: ['crates/**'] }],
    }));
    commitAll(planRepo.repo, 'base plan repo');
    git(planRepo.repo, ['checkout', '-q', '-b', 'port/main']);
    git(planRepo.repo, ['mv', 'crates/old.rs', 'crates/new.rs']);
    writeFileRel(planRepo.repo, 'crates/core_test.rs', Array.from({ length: 30 }, (_, i) => '// test line ' + i).join('\n') + '\n');
    commitAll(planRepo.repo, 'rename + large member test');
    const trunkSha = git(planRepo.repo, ['rev-parse', 'HEAD']);
    const planRes = runPort(['plan', '--json'], { cwd: planRepo.repo, stateRoot: planRepo.stateRoot });
    expect(planRes.status).toBe(0);
    const planSlice = JSON.parse(planRes.stdout).result.slices[0];
    expect(planSlice.files).toContain('crates/new.rs');
    expect(planSlice.files).toContain('crates/core_test.rs');
    expect(planSlice.deleted_files).toContain('crates/old.rs');
    expect(planSlice.source_lines).toBeLessThanOrEqual(10);
    expect(planSlice.excluded_lines).toBe(30);
    expect(planSlice.cut_commands.join('\n')).toContain(trunkSha);

    // 5. status drops landed slice lines from remaining gap once base tree matches trunk tree
    git(planRepo.repo, ['checkout', '-q', 'main']);
    git(planRepo.repo, ['mv', 'crates/old.rs', 'crates/new.rs']);
    writeFileRel(planRepo.repo, 'crates/core_test.rs', Array.from({ length: 30 }, (_, i) => '// test line ' + i).join('\n') + '\n');
    commitAll(planRepo.repo, 'land core slice onto main without syncing trunk');
    const stLanded = runPort(['status', '--json'], { cwd: planRepo.repo, stateRoot: planRepo.stateRoot });
    expect(stLanded.status).toBe(0);
    const stJ = JSON.parse(stLanded.stdout).result;
    expect(stJ.slices_landed).toBe(1);
    expect(stJ.gap.port_paths.files).toBe(0);
    expect(stJ.gap.port_paths.source_lines).toBe(0);

    // 6. port_named_globs binary source is rejected with PORT_SLICE_UNCOUNTABLE_SOURCE
    git(planRepo.repo, ['checkout', '-q', 'port/main']);
    fs.mkdirSync(path.join(planRepo.repo, 'extra'), { recursive: true });
    fs.writeFileSync(path.join(planRepo.repo, 'extra/blob.bin'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]));
    commitAll(planRepo.repo, 'binary in port_named_globs');
    const binNamedRes = runPort(['plan', '--json'], { cwd: planRepo.repo, stateRoot: planRepo.stateRoot });
    expect(binNamedRes.status).toBe(4);
    expect(JSON.parse(binNamedRes.stdout).error.code).toBe('PORT_SLICE_UNCOUNTABLE_SOURCE');

    // 7. CI templates keep persist-credentials: false and supply transient extraheader auth for private-repo fetches
    for (const rel of ['port/templates/port-slice-pr.yml', 'port/templates/port-status-schedule.yml']) {
      const yml = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      expect(yml).toContain('persist-credentials: false');
      expect(yml).toContain('GH_FETCH_TOKEN: ${{ github.token }}');
      expect(yml).toContain('http.https://github.com/.extraheader=');
      expect(yml).not.toMatch(/^\s*git fetch\b/m);
    }
  }, 30_000);

  test('audit isolates mutants_cmd cwd and --resume worktree; exec enforces spec.timeout_ms precedence and cancels detached-grandchild streams', async () => {
    const { repo, stateRoot } = initBaseRepo();
    writeFileRel(repo, 'crates/lib.ts', 'export function val(): number { return 1; }\n');
    writeFileRel(repo, 'tests/lib.test.ts', 'import { expect, test } from "bun:test"; import { val } from "../crates/lib"; test("v", () => expect(val()).toBe(1));\n');
    const markerFile = path.join(makeTempDir('gstack-port-mcwd-'), 'cwd.txt');
    const mutantsCmdScript = [
      'const fs = require("fs");',
      'fs.writeFileSync(' + JSON.stringify(markerFile) + ', process.cwd());',
      'console.log(JSON.stringify({ mutants: [{ id: "m1", file: "crates/lib.ts", find: "return 1;", replace: "return 2;" }] }));',
    ].join(' ');
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
      ci_parity: { globs: ['tests/*.test.ts'], require_per_slice: true },
      commands: {
        mutants_cmd: { argv: ['bun', '-e', mutantsCmdScript] },
        parity_test_cmd: { argv: ['bun', 'test', '{files}'] },
      },
    }));
    commitAll(repo, 'audit mutants_cmd setup');

    // 1. mutants_cmd runs in isolated detached worktree, NOT caller repoRoot
    const listRes = runPort(['audit', '--list', '--allow-repo-commands', '--json'], { cwd: repo, stateRoot });
    expect(listRes.status).toBe(0);
    const observedCwd = fs.readFileSync(markerFile, 'utf8').trim();
    expect(path.resolve(observedCwd)).not.toBe(fs.realpathSync(repo));
    expect(observedCwd).toContain('audit-wt');
    expect(fs.existsSync(observedCwd)).toBe(false);

    // 2. --resume uses fresh worktree attempt id even when audit-wt/<runId> already exists
    const aud1 = runPort(['audit', '--allow-repo-commands', '--json'], { cwd: repo, stateRoot });
    expect(aud1.status).toBe(0);
    const aud1J = JSON.parse(aud1.stdout).result;
    const projectsRoot = path.join(stateRoot, 'projects');
    const slugDirs = fs.readdirSync(projectsRoot);
    expect(slugDirs.length).toBeGreaterThan(0);
    const collisionDir = path.join(projectsRoot, slugDirs[0]!, 'port', 'audit-wt', aud1J.run_id);
    fs.mkdirSync(collisionDir, { recursive: true });
    const resumeRes = runPort(['audit', '--resume', aud1J.run_id, '--allow-repo-commands', '--json'], { cwd: repo, stateRoot });
    expect(resumeRes.status).toBe(0);
    expect(JSON.parse(resumeRes.stdout).result.resumed_from).toBe(aud1J.run_id);

    // 3. spec.timeout_ms takes precedence over global commands.timeout_ms
    const t0 = Date.now();
    const specTimeoutRes = await runAdapterCommand({
      name: 'commands.test_timeout',
      spec: { argv: ['bun', '-e', 'setTimeout(() => {}, 15000);'], timeout_ms: 200 },
      cwd: repo,
      allowRepoCommands: true,
      configProvenance: 'base',
      timeoutMs: 30_000,
      skipCiEventCheck: true,
    });
    expect(specTimeoutRes.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(5000);

    // 4. Child spawning a detached grandchild that inherits stdio pipes does not hang runAdapterCommand
    const t1 = Date.now();
    const grandchildRes = await runAdapterCommand({
      name: 'commands.detached_grandchild',
      spec: {
        argv: [
          'bun',
          '-e',
          'const cfg = process.platform === "win32" ? "NUL" : "/dev/null"; const p = Bun.spawn([process.execPath, "--no-env-file", "--config=" + cfg, "-e", "setTimeout(() => {}, 15000)"], { stdio: ["ignore", "inherit", "inherit"], detached: true }); p.unref(); console.log("parent-done");',
        ],
      },
      cwd: repo,
      allowRepoCommands: true,
      configProvenance: 'base',
      timeoutMs: 15_000,
      skipCiEventCheck: true,
    });
    expect(grandchildRes.exitCode).toBe(0);
    expect(grandchildRes.timedOut).toBe(false);
    expect(Date.now() - t1).toBeLessThan(4000);
  }, 30_000);

  test('exec cwd containment, dual CI event guard, head-bootstrap blob read, live sync lock, non-push local trunk creation, and withheld gap diff', async () => {
    const { repo, stateRoot } = initBaseRepo();
    const outsideDir = makeTempDir('gstack-port-outside-');
    // 1. exec rejects absolute, traversal, and symlink-escaping commands.*.cwd
    const linkDir = path.join(repo, 'escape-link');
    fs.symlinkSync(outsideDir, linkDir, 'dir');
    for (const badCwd of [outsideDir, '../', 'escape-link']) {
      let errCode = '';
      try {
        await runAdapterCommand({
          name: 'commands.cwd_test',
          spec: { argv: ['bun', '-e', 'console.log(1)'], cwd: badCwd },
          cwd: repo,
          allowRepoCommands: true,
          configProvenance: 'base',
          skipCiEventCheck: true,
        });
      } catch (err) {
        errCode = (err as { code?: string }).code ?? '';
      }
      expect(errCode).toBe('PORT_UNSAFE_PATH');
    }
    fs.unlinkSync(linkDir);

    // 2. GSTACK_PORT_CI_EVENT=pull_request cannot mask GITHUB_EVENT_NAME=pull_request_target
    expect(() => assertSafeCandidateCiEvent({
      GSTACK_PORT_CI_EVENT: 'pull_request',
      GITHUB_EVENT_NAME: 'pull_request_target',
    })).toThrow(/pull_request_target/);

    // 3. First-adoption PR on base-only static CI reads .gstack/port.json as a data-only blob from --head
    const adoptRepo = initBaseRepo();
    git(adoptRepo.repo, ['checkout', '-q', '-b', 'pr/adopt']);
    writeFileRel(adoptRepo.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
    }));
    commitAll(adoptRepo.repo, 'add initial port config');
    const prHeadSha = git(adoptRepo.repo, ['rev-parse', 'HEAD']);
    // Check out base only (no .gstack/port.json in worktree or on main)
    git(adoptRepo.repo, ['checkout', '-q', 'main']);
    expect(fs.existsSync(path.join(adoptRepo.repo, '.gstack/port.json'))).toBe(false);
    const bootRes = runPort(['check-slice', '--ci', '--base', 'main', '--head', prHeadSha, '--json'], {
      cwd: adoptRepo.repo,
      stateRoot: adoptRepo.stateRoot,
      env: { GITHUB_ACTIONS: 'true' },
    });
    expect(bootRes.status).toBe(0);
    const bootJ = JSON.parse(bootRes.stdout);
    expect(bootJ.config_source).toContain('head-bootstrap@');
    expect(bootJ.result.status).toBe('bootstrap');
    expect(bootJ.result.commands_executed).toBe(0);

    // 4. Live PID sync lock older than 1h is NOT stolen; non-push sync creates missing local trunk; withheld gap_cmd fails closed
    const bare = makeTempDir('gstack-port-sync2-bare-');
    git(bare, ['init', '--bare', '-q']);
    const src = initBaseRepo();
    writeFileRel(src.repo, 'tests/a.test.ts', 'export const a = 1;\n');
    writeFileRel(src.repo, 'crates/a.rs', 'pub fn a() -> i32 { 1 }\n');
    writeFileRel(src.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
      arms: { reference_arm: 'ts', port_arms: ['rust'] },
      ci_parity: { globs: ['tests/*.test.ts'], require_per_slice: true },
      commands: { parity_test_cmd: { argv: ['bun', '-e', 'console.log("tests/a.test.ts:"); console.log("1 pass"); console.log("0 fail");'] } },
    }));
    commitAll(src.repo, 'base');
    git(src.repo, ['remote', 'add', 'origin', bare]);
    git(src.repo, ['push', '-q', 'origin', 'main']);
    git(src.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(src.repo, 'crates/b.rs', 'pub fn b() -> i32 { 2 }\n');
    commitAll(src.repo, 'trunk');
    git(src.repo, ['push', '-q', 'origin', 'port/main']);
    git(src.repo, ['checkout', '-q', 'main']);
    writeFileRel(src.repo, 'src/c.ts', 'export const c = 3;\n');
    commitAll(src.repo, 'base advance');
    git(src.repo, ['push', '-q', 'origin', 'main']);
    git(src.repo, ['fetch', '-q', 'origin']);
    // Delete local port/main so only origin/port/main exists
    git(src.repo, ['branch', '-D', 'port/main']);

    // 4a. Backdated lock owned by live current PID is refused (not stolen!)
    const commonDir = git(src.repo, ['rev-parse', '--git-common-dir']);
    const absCommon = path.isAbsolute(commonDir) ? commonDir : path.resolve(src.repo, commonDir);
    const crypto = require('node:crypto');
    const lockHash = crypto.createHash('sha256').update('port/main').digest('hex').slice(0, 12);
    const lockFile = path.join(absCommon, 'gstack-port-sync-' + lockHash + '.lock');
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: 'live-owner', trunk: 'port/main', created_at: new Date(Date.now() - 7_200_000).toISOString() }) + '\n');
    const twoHoursAgo = new Date(Date.now() - 7_200_000);
    fs.utimesSync(lockFile, twoHoursAgo, twoHoursAgo);
    const lockedRes = runPort(['sync', '--allow-repo-commands', '--json'], { cwd: src.repo, stateRoot: src.stateRoot });
    expect(lockedRes.status).toBe(3);
    expect(JSON.parse(lockedRes.stdout).error.code).toBe('PORT_SYNC_LOCKED');
    expect(fs.existsSync(lockFile)).toBe(true);
    fs.unlinkSync(lockFile);

    // 4b. Non-push sync in clone with only origin/port/main creates refs/heads/port/main cleanly
    const createLocalRes = runPort(['sync', '--allow-repo-commands', '--json'], { cwd: src.repo, stateRoot: src.stateRoot });
    expect(createLocalRes.status).toBe(0);
    const createJ = JSON.parse(createLocalRes.stdout).result;
    expect(createJ.local_ref_state).toBe('updated');
    expect(git(src.repo, ['rev-parse', 'refs/heads/port/main'])).toBe(createJ.candidate_sha);

    // 4c. gap_cmd outputting PEM marker (withheld by redactor) fails closed instead of returning new_gaps=0
    writeFileRel(src.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
      arms: { reference_arm: 'ts', port_arms: ['rust'] },
      ci_parity: { globs: ['tests/*.test.ts'], require_per_slice: true },
      commands: {
        parity_test_cmd: { argv: ['bun', '-e', 'console.log("tests/a.test.ts:"); console.log("1 pass"); console.log("0 fail");'] },
        gap_cmd: { argv: ['bun', '-e', 'console.log("-----BEGIN " + "RSA PRIVATE KEY-----"); console.log("body");'] },
      },
    }));
    commitAll(src.repo, 'withheld gap_cmd');
    const withheldRes = runPort(['sync', '--allow-repo-commands', '--json'], { cwd: src.repo, stateRoot: src.stateRoot });
    expect(withheldRes.status).toBe(4);
    expect(JSON.parse(withheldRes.stdout).error.code).toBe('PORT_ADAPTER_OUTPUT_CAP');
  }, 30_000);

  test('parity multi-file attribution, {file} per-file execution, plan shallow/literal-pathspec/rename strictness, and audit redaction/runner-error/arm preflight', () => {
    // 1. Multi-file Cargo output without Running <file>.rs headers fails closed; with Running headers succeeds
    const cargoNoHeaders = parseParityTestSummary(
      Buffer.from('test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured\n'),
      0,
      ['tests/a.rs', 'tests/b.rs'],
    );
    expect(cargoNoHeaders.filesExecuted).toEqual([]);
    const cargoWithHeaders = parseParityTestSummary(
      Buffer.from('     Running tests/a.rs (target/debug/deps/a)\ntest result: ok. 2 passed; 0 failed; 0 ignored\n     Running tests/b.rs (target/debug/deps/b)\ntest result: ok. 2 passed; 0 failed; 0 ignored\n'),
      0,
      ['tests/a.rs', 'tests/b.rs'],
    );
    expect(cargoWithHeaders.filesExecuted).toEqual(['tests/a.rs', 'tests/b.rs']);

    // 2. {file} placeholder executes each required parity file individually
    const perFileRepo = initBaseRepo();
    writeFileRel(perFileRepo.repo, 'tests/a.test.ts', 'export const a = 1;\n');
    writeFileRel(perFileRepo.repo, 'tests/b.test.ts', 'export const b = 2;\n');
    writeFileRel(perFileRepo.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
      ci_parity: { globs: ['tests/*.test.ts'], require_per_slice: true },
      member_map: [{ id: 'core', paths: ['crates/**'], parity_files: ['tests/a.test.ts', 'tests/b.test.ts'] }],
      commands: {
        parity_test_cmd: { argv: ['bun', '-e', 'console.log("1 pass"); console.log("0 fail");', '{file}'] },
      },
    }));
    commitAll(perFileRepo.repo, 'base per-file');
    git(perFileRepo.repo, ['checkout', '-q', '-b', 'slice/per-file']);
    writeFileRel(perFileRepo.repo, 'crates/core.rs', 'pub fn f() -> i32 { 1 }\n');
    commitAll(perFileRepo.repo, 'slice change');
    const pfChk = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--run-parity', '--allow-repo-commands', '--json'], {
      cwd: perFileRepo.repo,
      stateRoot: perFileRepo.stateRoot,
    });
    expect(pfChk.status).toBe(0);
    expect(JSON.parse(pfChk.stdout).result.arm_results[0].files_executed).toEqual(['tests/a.test.ts', 'tests/b.test.ts']);
    expect(JSON.parse(pfChk.stdout).result.arm_results[0].executed_cases).toBe(2);

    // 3. plan refuses unrelated/shallow branches with no merge-base (PORT_SHALLOW_CLONE)
    const orphanRepo = initBaseRepo();
    writeFileRel(orphanRepo.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
    }));
    commitAll(orphanRepo.repo, 'base');
    git(orphanRepo.repo, ['checkout', '--orphan', 'port/main']);
    git(orphanRepo.repo, ['rm', '-rf', '-q', '.']);
    writeFileRel(orphanRepo.repo, 'crates/orphan.rs', 'pub fn o() {}\n');
    commitAll(orphanRepo.repo, 'orphan trunk');
    git(orphanRepo.repo, ['checkout', '-q', 'main']);
    const orphanPlan = runPort(['plan', '--json'], { cwd: orphanRepo.repo, stateRoot: orphanRepo.stateRoot });
    expect(orphanPlan.status).toBe(2);
    expect(JSON.parse(orphanPlan.stdout).error.code).toBe('PORT_SHALLOW_CLONE');

    // 4. plan emits --literal-pathspecs for bracketed paths AND classifies rename oldPath out of migrations/ as strict
    const renRepo = initBaseRepo();
    writeFileRel(renRepo.repo, 'migrations/001.sql', 'CREATE TABLE t (id INT);\n');
    writeFileRel(renRepo.repo, 'crates/old_src.rs', 'pub fn keep() -> i32 { 1 }\n');
    writeFileRel(renRepo.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
    }));
    commitAll(renRepo.repo, 'base rename strict');
    git(renRepo.repo, ['checkout', '-q', '-b', 'port/main']);
    fs.mkdirSync(path.join(renRepo.repo, 'docs'), { recursive: true });
    git(renRepo.repo, ['mv', 'migrations/001.sql', 'docs/001.sql']);
    git(renRepo.repo, ['mv', 'crates/old_src.rs', 'docs/old_src.rs']);
    writeFileRel(renRepo.repo, 'crates/[ab].rs', 'pub fn route() {}\n');
    commitAll(renRepo.repo, 'rename migration out + bracketed route');
    const renPlan = runPort(['plan', '--json'], { cwd: renRepo.repo, stateRoot: renRepo.stateRoot });
    expect(renPlan.status).toBe(0);
    const renSlices = JSON.parse(renPlan.stdout).result.slices as Array<{ strict: boolean; strict_reasons: string[]; files: string[]; deleted_files: string[]; cut_commands: string[] }>;
    const migSlice = renSlices.find((s) => s.deleted_files.includes('migrations/001.sql'));
    expect(migSlice?.strict).toBe(true);
    expect(migSlice?.strict_reasons).toContain('migration');
    const oldSrcSlice = renSlices.find((s) => s.deleted_files.includes('crates/old_src.rs'));
    expect(oldSrcSlice).toBeDefined();
    expect(renSlices.every((s) => s.cut_commands.every((c) => c.startsWith('git --literal-pathspecs ')))).toBe(true);

    // 5. audit redacts credential-bearing discovered mutant IDs on stderr & journal, classifies runner ENOENT as unbuildable, and preflights mutant.arm
    const audRepo = initBaseRepo();
    writeFileRel(audRepo.repo, 'crates/m.ts', 'export const v = 1;\n');
    writeFileRel(audRepo.repo, 'tests/m.test.ts', 'export const t = 1;\n');
    const fakeSecret = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
    writeFileRel(audRepo.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
      ci_parity: { globs: ['tests/*.test.ts'], require_per_slice: true },
      commands: {
        mutants_cmd: {
          argv: ['bun', '-e', 'console.log(JSON.stringify({ mutants: [{ id: "tok-" + ' + JSON.stringify(fakeSecret) + ', file: "crates/m.ts", find: "v = 1", replace: "v = 2" }] }))'],
        },
        parity_test_cmd: {
          argv: ['bun', '-e', 'const s = require("fs").readFileSync("crates/m.ts","utf8"); if (s.includes("v = 2")) { console.error("ENOENT: missing test binary"); process.exit(1); } console.log("tests/m.test.ts:"); console.log("1 pass"); console.log("0 fail");'],
        },
      },
    }));
    commitAll(audRepo.repo, 'audit redact + runner error');
    const audRes = runPort(['audit', '--allow-repo-commands', '--public-safe', '--json'], { cwd: audRepo.repo, stateRoot: audRepo.stateRoot });
    expect(audRes.status).toBe(4);
    expect(audRes.stderr).not.toContain(fakeSecret);
    expect(audRes.stdout).not.toContain(fakeSecret);
    const audJ = JSON.parse(audRes.stdout).result;
    expect(audJ.unbuildable).toBe(1);
    expect(audJ.caught).toBe(0);
    expect(fs.readFileSync(audJ.journal_path, 'utf8')).not.toContain(fakeSecret);

    // 5b. mutant.arm override is verified during baseline preflight
    writeFileRel(audRepo.repo, '.gstack/arm-mutants.json', JSON.stringify({
      mutants: [{ id: 'arm-m1', file: 'crates/m.ts', find: 'v = 1', replace: 'v = 2', arm: 'bad-arm' }],
    }));
    writeFileRel(audRepo.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
      arms: { reference_arm: 'ts', port_arms: ['rust'] },
      ci_parity: { globs: ['tests/*.test.ts'], require_per_slice: true },
      audit: { mutants_file: '.gstack/arm-mutants.json' },
      commands: {
        parity_test_cmd: {
          argv: ['bun', '-e', 'if (process.env.GSTACK_PORT_ARM === "bad-arm") process.exit(1); console.log("tests/m.test.ts:"); console.log("1 pass"); console.log("0 fail");'],
        },
      },
    }));
    commitAll(audRepo.repo, 'mutant arm preflight');
    const badArmRes = runPort(['audit', '--allow-repo-commands', '--json'], { cwd: audRepo.repo, stateRoot: audRepo.stateRoot });
    expect(badArmRes.status).toBe(3);
    expect(JSON.parse(badArmRes.stdout).error.code).toBe('PORT_AUDIT_BASELINE_FAILED');
  }, 30_000);

  test('non-push sync preserves unpushed local commits on --trunk origin/<trunk>, exec allows cwd ".", audit fans out {file}, and schedule template reads base_branch', async () => {
    // 1. Non-push sync with --trunk origin/port/main preserves unpushed local trunk commits
    const bareDir = makeTempDir('gstack-port-nonpush-bare-');
    git(bareDir, ['init', '--bare', '-q']);
    const { repo, stateRoot } = initBaseRepo();
    writeFileRel(repo, 'tests/a.test.ts', 'export const a = 1;\n');
    writeFileRel(repo, 'crates/lib.rs', 'pub fn v() -> i32 { 1 }\n');
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
      arms: { reference_arm: 'ts', port_arms: ['rust'] },
      ci_parity: { globs: ['tests/*.test.ts'], require_per_slice: true },
      commands: { parity_test_cmd: { argv: ['bun', '-e', 'console.log("tests/a.test.ts:"); console.log("1 pass"); console.log("0 fail");'] } },
    }));
    commitAll(repo, 'base');
    git(repo, ['remote', 'add', 'origin', bareDir]);
    git(repo, ['push', '-q', 'origin', 'main']);
    git(repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(repo, 'crates/p.rs', 'pub fn p() -> i32 { 2 }\n');
    commitAll(repo, 'remote trunk');
    git(repo, ['push', '-q', 'origin', 'port/main']);
    writeFileRel(repo, 'crates/local_only.rs', 'pub fn keep() -> i32 { 42 }\n');
    commitAll(repo, 'unpushed local trunk commit');
    const localOnlySha = git(repo, ['rev-parse', 'refs/heads/port/main']);
    git(repo, ['checkout', '-q', 'main']);
    writeFileRel(repo, 'src/base_new.ts', 'export const b = 1;\n');
    commitAll(repo, 'base advance');
    git(repo, ['push', '-q', 'origin', 'main']);
    git(repo, ['fetch', '-q', 'origin']);
    const nonPush = runPort(['sync', '--base', 'main', '--trunk', 'origin/port/main', '--allow-repo-commands', '--json'], { cwd: repo, stateRoot });
    expect(nonPush.status).toBe(0);
    const npJ = JSON.parse(nonPush.stdout).result;
    expect(npJ.local_ref_state).toBe('skipped');
    expect(npJ.ff_command).toContain('rebase');
    expect(git(repo, ['rev-parse', 'refs/heads/port/main'])).toBe(localOnlySha);

    // 2. exec accepts cwd "." cleanly
    const dotRes = await runAdapterCommand({
      name: 'commands.dot_cwd',
      spec: { argv: ['bun', '-e', 'console.log("ok")'], cwd: '.' },
      cwd: repo,
      allowRepoCommands: true,
      configProvenance: 'base',
      skipCiEventCheck: true,
    });
    expect(dotRes.exitCode).toBe(0);

    // 3. audit fans out {file} across all parity files so a mutant caught only by file #2 is caught
    const audRepo = initBaseRepo();
    writeFileRel(audRepo.repo, 'crates/x.ts', 'export const x = 1;\n');
    writeFileRel(audRepo.repo, 'tests/t1.test.ts', 'export const t1 = 1;\n');
    writeFileRel(audRepo.repo, 'tests/t2.test.ts', 'export const t2 = 2;\n');
    writeFileRel(audRepo.repo, '.gstack/mutants.json', JSON.stringify({
      mutants: [{ id: 'm-second-file', file: 'crates/x.ts', find: 'x = 1', replace: 'x = 2' }],
    }));
    writeFileRel(audRepo.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
      ci_parity: { globs: ['tests/*.test.ts'], require_per_slice: true },
      audit: { mutants_file: '.gstack/mutants.json' },
      commands: {
        parity_test_cmd: {
          argv: [
            'bun',
            '-e',
            'const f = process.argv[1]; const src = require("fs").readFileSync("crates/x.ts","utf8"); if (f.endsWith("t2.test.ts") && src.includes("x = 2")) { console.error("FAIL " + f); console.error("0 pass"); console.error("1 fail"); process.exit(1); } console.log(f + ":"); console.log("1 pass"); console.log("0 fail");',
            '{file}',
          ],
        },
      },
    }));
    commitAll(audRepo.repo, 'audit {file} fanout');
    const audFan = runPort(['audit', '--allow-repo-commands', '--json'], { cwd: audRepo.repo, stateRoot: audRepo.stateRoot });
    expect(audFan.status).toBe(0);
    expect(JSON.parse(audFan.stdout).result.caught).toBe(1);

    // 4. port-status-schedule.yml reads configured base_branch from .gstack/port.json
    const schedYml = fs.readFileSync(path.join(ROOT, 'port/templates/port-status-schedule.yml'), 'utf8');
    expect(schedYml).toContain('.base_branch');
    expect(schedYml).toContain('steps.refs.outputs.base');
  }, 30_000);
  test('plan preserves inbound and outbound depends_on across split :strict members (2-file migration repro)', () => {
    // Exact 2-file repro: empty main base; port/main adds src/zlib.ts (10 exports) and src/migrations/up.ts importing zz_1
    const { repo, stateRoot } = initBaseRepo();
    git(repo, ['checkout', '-q', '-b', 'port/main']);
    const zlibExports = Array.from({ length: 10 }, (_, i) => 'export function zz_' + (i + 1) + '(): number { return ' + (i + 1) + '; }').join('\n') + '\n';
    writeFileRel(repo, 'src/zlib.ts', zlibExports);
    writeFileRel(repo, 'src/migrations/up.ts', "import { zz_1 } from '../zlib.ts';\nexport const migrated = zz_1();\n");
    writeFileRel(repo, '.gstack/members.json', JSON.stringify([
      { id: 'zlib', paths: ['src/zlib.ts'] },
      { id: 'up', paths: ['src/migrations/up.ts'], depends_on: ['zlib'] },
    ], null, 2));
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['src/**'] },
      member_map_file: '.gstack/members.json',
    }, null, 2));
    commitAll(repo, 'add zlib and migration');

    const res = runPort(['plan', '--base', 'main', '--trunk', 'port/main', '--trust', 'worktree', '--json'], { cwd: repo, stateRoot });
    expect(res.status).toBe(0);
    const plan = JSON.parse(res.stdout).result as {
      dep_order: string;
      slices: Array<{ id: string; members: string[]; strict: boolean; depends_on_slices: string[] }>;
    };
    expect(plan.dep_order).toBe('static');
    const zlibIdx = plan.slices.findIndex((s) => s.members.includes('zlib'));
    const upIdx = plan.slices.findIndex((s) => s.members.includes('up:strict'));
    expect(zlibIdx).toBeGreaterThanOrEqual(0);
    expect(upIdx).toBeGreaterThan(zlibIdx);
    expect(plan.slices[upIdx]!.strict).toBe(true);
    expect(plan.slices[upIdx]!.depends_on_slices).toContain(plan.slices[zlibIdx]!.id);

    // Inbound edge into a split :strict member with zero code imports (alphabetically earlier 'aaa' depends_on 'mig')
    const inRepo = initBaseRepo();
    git(inRepo.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(inRepo.repo, 'src/aaa.ts', 'export const a = 1;\n');
    writeFileRel(inRepo.repo, 'src/migrations/001.sql', 'CREATE TABLE items(id INT);\n');
    writeFileRel(inRepo.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['src/**'] },
      member_map: [
        { id: 'aaa', paths: ['src/aaa.ts'], depends_on: ['mig'] },
        { id: 'mig', paths: ['src/migrations/**'] },
      ],
    }));
    commitAll(inRepo.repo, 'inbound dep on split strict migration');

    const inRes = runPort(['plan', '--base', 'main', '--trunk', 'port/main', '--trust', 'worktree', '--json'], {
      cwd: inRepo.repo,
      stateRoot: inRepo.stateRoot,
    });
    expect(inRes.status).toBe(0);
    const inPlan = JSON.parse(inRes.stdout).result as {
      dep_order: string;
      slices: Array<{ id: string; members: string[]; depends_on_slices: string[] }>;
    };
    expect(inPlan.dep_order).toBe('static');
    const migIdx = inPlan.slices.findIndex((s) => s.members.includes('mig:strict'));
    const aaaIdx = inPlan.slices.findIndex((s) => s.members.includes('aaa'));
    expect(migIdx).toBeGreaterThanOrEqual(0);
    expect(aaaIdx).toBeGreaterThan(migIdx);
    expect(inPlan.slices[aaaIdx]!.depends_on_slices).toContain(inPlan.slices[migIdx]!.id);
  });

  test('plan and check-slice share import-based test attachment, preserve strict parity tests, and chunk unattached tests', () => {
    const { repo, stateRoot } = initBaseRepo();
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: {
        port_paths: ['src/**', 'rust/**'],
        test_globs: ['tests/**/*.test.ts', 'rust/tests/*.rs'],
      },
      limits: { cap_source_lines: 25 },
      ci_parity: { globs: ['tests/**/*.test.ts', 'rust/tests/*.rs'], require_per_slice: true },
      member_map: [
        { id: 'link-reads', paths: ['src/link-reads.ts'] },
        { id: 'other', paths: ['src/other.ts'] },
        { id: 'mig', paths: ['src/migrations/up.ts'], strict: true, parity_files: ['tests/mig-parity.test.ts'] },
        { id: 'rust-codec', paths: ['rust/src/**'] },
      ],
    }));
    commitAll(repo, 'base config');

    git(repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(repo, 'src/link-reads.ts', 'export function readLink(id: string): string { return id; }\n' + linesOf('lr', 20));
    writeFileRel(repo, 'src/other.ts', 'export function otherFn(): number { return 42; }\n' + linesOf('oth', 20));
    writeFileRel(repo, 'src/migrations/up.ts', 'export const MIG_VERSION = 1;\n');
    writeFileRel(repo, 'rust/src/lib.rs', 'pub mod codec;\n');
    writeFileRel(repo, 'rust/src/codec.rs', 'pub fn encode(v: i32) -> i32 { v + 1 }\n' + linesOf('rc', 18));
    // Test filename stem differs from link-reads.ts, attached purely via static import!
    writeFileRel(repo, 'tests/link-read-options.test.ts', "import { readLink } from '../src/link-reads.ts';\nexport const ok = readLink('x');\n");
    writeFileRel(repo, 'tests/other.test.ts', "import { otherFn } from '../src/other.ts';\nexport const ok = otherFn();\n");
    // Strict member parity test outside member.paths
    writeFileRel(repo, 'tests/mig-parity.test.ts', 'export const migCheck = true;\n');
    // Rust integration test importing crate::codec
    writeFileRel(repo, 'rust/tests/codec_int.rs', 'use crate::codec::encode;\nfn check() { let _ = encode(1); }\n');
    // Truly unattached test files exceeding cap (20 + 20 > 25) -> chunked into 2 test-only slices
    writeFileRel(repo, 'tests/unattached-a.test.ts', linesOf('ua', 20));
    writeFileRel(repo, 'tests/unattached-b.test.ts', linesOf('ub', 20));
    commitAll(repo, 'trunk sources and tests');

    const planRes = runPort(['plan', '--base', 'main', '--trunk', 'port/main', '--json'], { cwd: repo, stateRoot });
    expect(planRes.status).toBe(0);
    const plan = JSON.parse(planRes.stdout).result as {
      missing_parity_slices: string[];
      slices: Array<{ id: string; members: string[]; files: string[]; parity_files: string[]; strict: boolean; source_lines: number; excluded_lines: number }>;
    };
    expect(plan.missing_parity_slices).toEqual([]);

    const lrSlice = plan.slices.find((s) => s.files.includes('src/link-reads.ts'));
    expect(lrSlice).toBeDefined();
    expect(lrSlice!.files).toContain('tests/link-read-options.test.ts');
    expect(lrSlice!.parity_files).toContain('tests/link-read-options.test.ts');

    const migSlice = plan.slices.find((s) => s.members.includes('mig'));
    expect(migSlice).toBeDefined();
    expect(migSlice!.strict).toBe(true);
    expect(migSlice!.files).toContain('tests/mig-parity.test.ts');
    expect(migSlice!.parity_files).toContain('tests/mig-parity.test.ts');

    const rustSlice = plan.slices.find((s) => s.files.includes('rust/src/codec.rs'));
    expect(rustSlice).toBeDefined();
    expect(rustSlice!.files).toContain('rust/tests/codec_int.rs');
    expect(rustSlice!.parity_files).toContain('rust/tests/codec_int.rs');

    const unattachedSlices = plan.slices.filter((s) => s.source_lines === 0);
    expect(unattachedSlices.length).toBe(2);
    expect(unattachedSlices.every((s) => s.excluded_lines <= 25)).toBe(true);

    // Cut the link-reads slice and verify check-slice agrees on tests/link-read-options.test.ts
    git(repo, ['checkout', '-q', '-b', 'slice/link-reads', 'main']);
    git(repo, ['restore', '--source=port/main', '--staged', '--worktree', '--', ...lrSlice!.files]);
    commitAll(repo, 'cut link-reads slice');
    const chkCut = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: repo, stateRoot });
    expect(chkCut.status).toBe(0);
    expect(JSON.parse(chkCut.stdout).result.required_parity_files).toContain('tests/link-read-options.test.ts');

    // Cut the strict mig slice (with its external parity test) -> passes check-slice without PORT_SLICE_STRICT_MIXED
    git(repo, ['checkout', '-q', '-b', 'slice/mig', 'main']);
    git(repo, ['restore', '--source=port/main', '--staged', '--worktree', '--', ...migSlice!.files]);
    commitAll(repo, 'cut strict mig slice');
    const chkMig = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: repo, stateRoot });
    expect(chkMig.status).toBe(0);
    const migChkJ = JSON.parse(chkMig.stdout).result;
    expect(migChkJ.strict).toBe(true);
    expect(migChkJ.required_parity_files).toContain('tests/mig-parity.test.ts');

    // Also verify check-slice finds unchanged tests/link-read-options.test.ts via import analysis when PR touches only src/link-reads.ts
    git(repo, ['checkout', '-q', 'main']);
    writeFileRel(repo, 'tests/link-read-options.test.ts', "import { readLink } from '../src/link-reads.ts';\nexport const ok = readLink('x');\n");
    commitAll(repo, 'pre-existing parity test on main');
    git(repo, ['checkout', '-q', '-b', 'slice/link-reads-only']);
    writeFileRel(repo, 'src/link-reads.ts', 'export function readLink(id: string): string { return id.trim(); }\n');
    commitAll(repo, 'change only src/link-reads.ts');
    const chkUnchangedTest = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: repo, stateRoot });
    expect(chkUnchangedTest.status).toBe(0);
    expect(JSON.parse(chkUnchangedTest.stdout).result.required_parity_files).toContain('tests/link-read-options.test.ts');
  });

  test('init-config --detect resolves origin/<trunk>, excludes docs, keeps all code roots, populates test_globs, and member_map_file supports >256KiB up to 4MiB', () => {
    const upstream = initBaseRepo();
    writeFileRel(upstream.repo, '.github/workflows/ci.yml', 'name: ci\n');
    commitAll(upstream.repo, 'base ci');
    git(upstream.repo, ['checkout', '-q', '-b', 'port/main']);
    // Docs have more lines than rust/**, yet docs must be excluded and both src/** + rust/** selected!
    writeFileRel(upstream.repo, 'docs/architecture.md', linesOf('doc', 500));
    writeFileRel(upstream.repo, 'src/docs/guide.md', linesOf('nesteddoc', 300));
    writeFileRel(upstream.repo, 'README.md', linesOf('readme', 200));
    writeFileRel(upstream.repo, 'src/app.ts', linesOf('src', 1200));
    writeFileRel(upstream.repo, 'rust/src/lib.rs', linesOf('rs', 150));
    writeFileRel(upstream.repo, 'tests/app.test.ts', 'export const t = 1;\n');
    writeFileRel(upstream.repo, 'tests/helpers/setup.ts', 'export const helper = 1;\n');
    writeFileRel(upstream.repo, 'src/__tests__/util.test.ts', 'export const u = 1;\n');
    commitAll(upstream.repo, 'multi-language port additions');
    git(upstream.repo, ['checkout', '-q', 'main']);

    // Clone only main (no local port/main branch — only origin/port/main exists!)
    const cloneParent = makeTempDir('gstack-port-detect-');
    const cloneDir = path.join(cloneParent, 'clone');
    const stateRoot = makeTempDir('gstack-port-detect-state-');
    git(cloneParent, ['clone', '-q', upstream.repo, cloneDir]);
    expect(git(cloneDir, ['branch', '--list', 'port/main'])).toBe('');

    const det = runPort(['init-config', '--detect', '--base', 'main', '--trunk', 'port/main', '--json'], {
      cwd: cloneDir,
      stateRoot,
    });
    expect(det.status).toBe(0);
    const detCfg = JSON.parse(det.stdout).result.config as {
      paths: { port_paths: string[]; test_globs?: string[] };
      ci_parity?: { globs: string[] };
    };
    expect(detCfg.paths.port_paths).toContain('src/**');
    expect(detCfg.paths.port_paths).toContain('rust/**');
    expect(detCfg.paths.port_paths).not.toContain('docs/**');
    expect(detCfg.paths.test_globs).toBeDefined();
    expect(detCfg.paths.test_globs).toContain('tests/**');
    expect(detCfg.paths.test_globs).toContain('**/*.test.*');
    expect(detCfg.paths.test_globs).toContain('**/__tests__/**');
    expect(detCfg.ci_parity?.globs).toContain('tests/**/*.test.*');
    expect(detCfg.ci_parity?.globs).not.toContain('tests/**/*.ts');

    // External member_map_file > 256 KiB (e.g. ~380 KiB) loads cleanly in both worktree and base trust modes,
    // while .gstack/port.json > 256 KiB stays rejected.
    const bigRepo = initBaseRepo();
    const bigMembers = Array.from({ length: 3000 }, (_, i) => ({
      id: 'mod-' + String(i).padStart(4, '0'),
      paths: ['src/generated/module_' + String(i).padStart(4, '0') + '.ts'],
      description: 'Generated migration unit entry for module number ' + i + ' padding-for-size-check',
    }));
    const bigMapJson = JSON.stringify(bigMembers);
    expect(Buffer.byteLength(bigMapJson, 'utf8')).toBeGreaterThan(256 * 1024);
    expect(Buffer.byteLength(bigMapJson, 'utf8')).toBeLessThan(4 * 1024 * 1024);
    writeFileRel(bigRepo.repo, '.gstack/members.json', bigMapJson);
    writeFileRel(bigRepo.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['src/**'] },
      member_map_file: '.gstack/members.json',
    }));
    commitAll(bigRepo.repo, 'base with >256KiB member_map_file');
    git(bigRepo.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(bigRepo.repo, 'src/generated/module_0001.ts', 'export const v = 1;\n');
    commitAll(bigRepo.repo, 'add one generated module');

    const basePlan = runPort(['plan', '--base', 'main', '--trunk', 'port/main', '--trust', 'base', '--json'], {
      cwd: bigRepo.repo,
      stateRoot: bigRepo.stateRoot,
    });
    expect(basePlan.status).toBe(0);
    const wtPlan = runPort(['plan', '--base', 'main', '--trunk', 'port/main', '--trust', 'worktree', '--json'], {
      cwd: bigRepo.repo,
      stateRoot: bigRepo.stateRoot,
    });
    expect(wtPlan.status).toBe(0);

    // .gstack/port.json itself stays capped at 256 KiB
    writeFileRel(bigRepo.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['src/**'] },
      member_map: bigMembers,
    }));
    const oversizedCfg = runPort(['plan', '--base', 'main', '--trunk', 'port/main', '--trust', 'worktree', '--json'], {
      cwd: bigRepo.repo,
      stateRoot: bigRepo.stateRoot,
    });
    expect(oversizedCfg.status).toBe(2);
    expect(JSON.parse(oversizedCfg.stdout).error.code).toBe('PORT_CONFIG_INVALID');
  });

  test('plan auto-subdivides oversized directories and orders TS/JS + Rust units via built-in name-level diff edges without false whole-file cycles', () => {
    const { repo, stateRoot } = initBaseRepo();
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['src/**', 'crates/**'] },
      limits: { cap_source_lines: 35 },
    }));
    // Pre-existing mutual whole-file cycle between src/mod-a.ts and src/mod-b.ts on main!
    writeFileRel(repo, 'src/mod-a.ts', "import { stableB } from './mod-b.ts';\nexport function stableA(): number { return stableB(); }\n");
    writeFileRel(repo, 'src/mod-b.ts', "import { stableA } from './mod-a.ts';\nexport function stableB(): number { return typeof stableA === 'function' ? 1 : 0; }\n");
    writeFileRel(repo, 'crates/eng/src/lib.rs', 'pub mod alpha;\npub mod zebra;\n');
    commitAll(repo, 'base with pre-existing mutual imports');

    git(repo, ['checkout', '-q', '-b', 'port/main']);
    // Trunk adds freshB to mod-b.ts (stableB unchanged) and calls freshB from mod-a.ts (stableA unchanged).
    // Combined dir:src is > 35 lines -> auto-subdivides into file:src/mod-a.ts and file:src/mod-b.ts.
    // Name-level diff edges produce ONLY mod-a -> mod-b (acyclic DAG, NOT an oversized cycle!).
    writeFileRel(
      repo,
      'src/mod-b.ts',
      "import { stableA } from './mod-a.ts';\nexport function stableB(): number { return typeof stableA === 'function' ? 1 : 0; }\n" +
        'export function freshB(): number {\n' +
        linesOf('fb', 20) +
        '  return 7;\n}\n',
    );
    writeFileRel(
      repo,
      'src/mod-a.ts',
      "import { stableB, freshB } from './mod-b.ts';\nexport function stableA(): number { return stableB(); }\n" +
        'export function useFresh(): number {\n' +
        linesOf('ua', 20) +
        '  return freshB();\n}\n',
    );
    // Rust name-level diff edge: alpha.rs uses crate::zebra::new_fn (even though alpha < zebra alphabetically!)
    writeFileRel(repo, 'crates/eng/src/zebra.rs', 'pub fn new_fn() -> i32 {\n' + linesOf('zb', 20) + '  1\n}\n');
    writeFileRel(repo, 'crates/eng/src/alpha.rs', 'use crate::zebra::new_fn;\npub fn call_new() -> i32 {\n' + linesOf('al', 20) + '  new_fn()\n}\n');
    commitAll(repo, 'add name-level diff deps across TS and Rust');

    const res = runPort(['plan', '--base', 'main', '--trunk', 'port/main', '--json'], { cwd: repo, stateRoot });
    expect(res.status).toBe(0);
    const plan = JSON.parse(res.stdout).result as {
      dep_order: string;
      oversized_units: unknown[];
      oversized_sccs: unknown[];
      slices: Array<{ id: string; files: string[]; depends_on_slices: string[] }>;
    };
    expect(plan.dep_order).toBe('static');
    expect(plan.oversized_units).toEqual([]);
    expect(plan.oversized_sccs).toEqual([]);

    const modBIdx = plan.slices.findIndex((s) => s.files.includes('src/mod-b.ts'));
    const modAIdx = plan.slices.findIndex((s) => s.files.includes('src/mod-a.ts'));
    expect(modBIdx).toBeGreaterThanOrEqual(0);
    expect(modAIdx).toBeGreaterThan(modBIdx);
    expect(plan.slices[modAIdx]!.depends_on_slices).toContain(plan.slices[modBIdx]!.id);

    const zebraIdx = plan.slices.findIndex((s) => s.files.includes('crates/eng/src/zebra.rs'));
    const alphaIdx = plan.slices.findIndex((s) => s.files.includes('crates/eng/src/alpha.rs'));
    expect(zebraIdx).toBeGreaterThanOrEqual(0);
    expect(alphaIdx).toBeGreaterThan(zebraIdx);
    expect(plan.slices[alphaIdx]!.depends_on_slices).toContain(plan.slices[zebraIdx]!.id);
  });

  test('audit caught_by reports failing test file (not passing first file), and status reports planned slice count and packed-refs freshness', () => {
    // 1. Unit tests of extractCaughtBy across Bun, Jest/Vitest, pytest, and cargo test
    expect(extractCaughtBy('tests/jobs-health.test.ts:\n(pass) health ok [1.00ms]\n\ntests/links.test.ts:\n(fail) resolves links [2.00ms]\nerror: expect(1).toBe(2)\n')).toBe('tests/links.test.ts');
    expect(extractCaughtBy('PASS tests/jobs-health.test.ts\nFAIL tests/links.test.ts\n  × resolves links\n')).toBe('tests/links.test.ts');
    expect(extractCaughtBy('tests/test_jobs_health.py .\ntests/test_links.py F\nFAILED tests/test_links.py::test_read - AssertionError\n')).toBe('tests/test_links.py');
    expect(extractCaughtBy('Running tests/jobs_health.rs (target/debug/deps/jh)\nRunning tests/links.rs (target/debug/deps/ln)\nrunning 1 test\ntest ok_case ... ok\ntest result: ok. 1 passed; 0 failed; 0 ignored\nrunning 1 test\ntest fail_case ... FAILED\ntest result: FAILED. 0 passed; 1 failed; 0 ignored\n')).toBe('tests/links.rs');

    // 2. End-to-end audit where jobs-health.test.ts passes first and links.test.ts fails second -> caught_by === tests/links.test.ts
    const audRepo = initBaseRepo();
    writeFileRel(audRepo.repo, 'src/links.ts', 'export function resolveLink(x: number): number { return x + 1; }\n');
    writeFileRel(audRepo.repo, 'tests/jobs-health.test.ts', 'import { expect, test } from "bun:test";\ntest("health ok", () => { expect(true).toBe(true); });\n');
    writeFileRel(audRepo.repo, 'tests/links.test.ts', 'import { expect, test } from "bun:test";\nimport { resolveLink } from "../src/links.ts";\ntest("links ok", () => { expect(resolveLink(1)).toBe(2); });\n');
    writeFileRel(audRepo.repo, '.gstack/mutants.json', JSON.stringify({
      mutants: [{ id: 'm-links-offbyone', file: 'src/links.ts', find: 'return x + 1;', replace: 'return x + 2;' }],
    }));
    writeFileRel(audRepo.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['src/**'], test_globs: ['tests/**'] },
      ci_parity: { globs: ['tests/*.test.ts'], require_per_slice: true },
      audit: { mutants_file: '.gstack/mutants.json' },
      commands: {
        parity_test_cmd: { argv: ['bun', 'test', '{files}'] },
      },
    }));
    commitAll(audRepo.repo, 'audit caught_by repro');
    const audRes = runPort(['audit', '--allow-repo-commands', '--json'], { cwd: audRepo.repo, stateRoot: audRepo.stateRoot });
    expect(audRes.status).toBe(0);
    const audJ = JSON.parse(audRes.stdout).result as { verdicts: Array<{ id: string; status: string; caught_by?: string }> };
    expect(audJ.verdicts[0]!.status).toBe('caught');
    expect(audJ.verdicts[0]!.caught_by).toBe('tests/links.test.ts');

    // 3. Status reports planned slice count (2 slices) instead of raw member_map count (10 entries),
    //    and drops unlanded_slices to 1 when slice 1 lands.
    const stRepo = initBaseRepo();
    const tenMembers = Array.from({ length: 10 }, (_, i) => ({
      id: 'm' + String(i).padStart(2, '0'),
      paths: ['src/m' + String(i).padStart(2, '0') + '.ts'],
    }));
    writeFileRel(stRepo.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['src/**'] },
      limits: { cap_source_lines: 50 },
      member_map: tenMembers,
    }));
    commitAll(stRepo.repo, 'base 10-member map');
    git(stRepo.repo, ['checkout', '-q', '-b', 'port/main']);
    for (let i = 0; i < 10; i++) {
      writeFileRel(stRepo.repo, 'src/m' + String(i).padStart(2, '0') + '.ts', linesOf('m' + i, 10));
    }
    commitAll(stRepo.repo, '10 files totaling 100 lines -> 2 planned slices');
    const stBefore = runPort(['status', '--base', 'main', '--trunk', 'port/main', '--json'], { cwd: stRepo.repo, stateRoot: stRepo.stateRoot });
    expect(stBefore.status).toBe(0);
    const sbJ = JSON.parse(stBefore.stdout).result;
    expect(sbJ.slices_planned).toBe(2);
    expect(sbJ.slices_landed).toBe(0);
    expect(sbJ.unlanded_slices).toBe(2);

    // Land slice 1 (first 5 files) onto main without syncing trunk
    git(stRepo.repo, ['checkout', '-q', 'main']);
    for (let i = 0; i < 5; i++) {
      writeFileRel(stRepo.repo, 'src/m' + String(i).padStart(2, '0') + '.ts', linesOf('m' + i, 10));
    }
    commitAll(stRepo.repo, 'land slice 1');
    const stAfter = runPort(['status', '--base', 'main', '--trunk', 'port/main', '--json'], { cwd: stRepo.repo, stateRoot: stRepo.stateRoot });
    expect(stAfter.status).toBe(0);
    const saJ = JSON.parse(stAfter.stdout).result;
    expect(saJ.slices_planned).toBe(2);
    expect(saJ.slices_landed).toBe(1);
    expect(saJ.unlanded_slices).toBe(1);

    // 4. Status measureRefFreshness on fresh full clone with packed-refs only (no FETCH_HEAD, no loose refs)
    const up = initBaseRepo();
    writeFileRel(up.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['src/**'] },
      limits: { ref_stale_hours: 12 },
    }));
    commitAll(up.repo, 'base cfg');
    git(up.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(up.repo, 'src/x.ts', 'export const x = 1;\n');
    commitAll(up.repo, 'trunk x');
    git(up.repo, ['checkout', '-q', 'main']);

    const cloneParent = makeTempDir('gstack-port-fresh-');
    const cloneDir = path.join(cloneParent, 'clone');
    const cloneState = makeTempDir('gstack-port-fresh-state-');
    git(cloneParent, ['clone', '-q', up.repo, cloneDir]);
    git(cloneDir, ['pack-refs', '--all']);
    const fetchHeadFile = path.join(cloneDir, '.git', 'FETCH_HEAD');
    if (fs.existsSync(fetchHeadFile)) fs.rmSync(fetchHeadFile);
    const looseOriginMain = path.join(cloneDir, '.git', 'refs', 'remotes', 'origin', 'main');
    if (fs.existsSync(looseOriginMain)) fs.rmSync(looseOriginMain);

    const freshRes = runPort(['status', '--base', 'origin/main', '--trunk', 'origin/port/main', '--json'], {
      cwd: cloneDir,
      stateRoot: cloneState,
    });
    expect(freshRes.status).toBe(0);
    expect(JSON.parse(freshRes.stdout).result.ref_freshness).toBe('ok');

    // Backdate packed-refs by 24h -> ref_freshness becomes 'stale'
    const packedPath = path.join(cloneDir, '.git', 'packed-refs');
    const oldSec = Math.floor((Date.now() - 24 * 3_600_000) / 1000);
    fs.utimesSync(packedPath, oldSec, oldSec);
    const staleRes = runPort(['status', '--base', 'origin/main', '--trunk', 'origin/port/main', '--json'], {
      cwd: cloneDir,
      stateRoot: cloneState,
    });
    expect(staleRes.status).toBe(0);
    expect(JSON.parse(staleRes.stdout).result.ref_freshness).toBe('stale');

    // Unrelated FETCH_HEAD does NOT clear staleness of origin/main
    fs.writeFileSync(fetchHeadFile, '0000000000000000000000000000000000000001\t\tbranch \'unrelated-branch\' of ' + up.repo + '\n');
    const unrelatedFetchRes = runPort(['status', '--base', 'origin/main', '--trunk', 'origin/port/main', '--json'], {
      cwd: cloneDir,
      stateRoot: cloneState,
    });
    expect(unrelatedFetchRes.status).toBe(0);
    expect(JSON.parse(unrelatedFetchRes.stdout).result.ref_freshness).toBe('stale');

    // Matching FETCH_HEAD for main restores ref_freshness === 'ok'
    const mainSha = git(cloneDir, ['rev-parse', 'origin/main']);
    fs.writeFileSync(fetchHeadFile, mainSha + "\t\tbranch 'main' of " + up.repo + '\n');
    const matchedFetchRes = runPort(['status', '--base', 'origin/main', '--trunk', 'origin/port/main', '--json'], {
      cwd: cloneDir,
      stateRoot: cloneState,
    });
    expect(matchedFetchRes.status).toBe(0);
    expect(JSON.parse(matchedFetchRes.stdout).result.ref_freshness).toBe('ok');
  }, 30_000);

  test('review regressions A: regex-safe name-deps, split :strict new parity_files, and per-source Tier 3 stem fallback', () => {
    // A.1: string-literal / template-literal exports and $-prefixed identifiers never crash plan/status
    const a1 = initBaseRepo();
    writeFileRel(a1.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['src/**'] },
      limits: { cap_source_lines: 50 },
    }));
    commitAll(a1.repo, 'base');
    git(a1.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(
      a1.repo,
      'src/a/utils.ts',
      'export const doc = `\nexport { foo(bar as baz }\n`;\nexport const $store = 1;\nexport { $store as storeAlias };\n',
    );
    writeFileRel(
      a1.repo,
      'src/b/consumer.ts',
      'import * as $utils from "../a/utils";\nexport const v = $utils.$store;\n',
    );
    commitAll(a1.repo, 'trunk ts edge exports');
    git(a1.repo, ['checkout', '-q', 'main']);

    const planA1 = runPort(['plan', '--json'], { cwd: a1.repo, stateRoot: a1.stateRoot });
    expect(planA1.status).toBe(0);
    const planA1J = JSON.parse(planA1.stdout).result;
    const slicesA1 = planA1J.slices as Array<{ id: string; files: string[]; depends_on_slices: string[] }>;
    const utilsSlice = slicesA1.find((s) => s.files.includes('src/a/utils.ts'))!;
    const consumerSlice = slicesA1.find((s) => s.files.includes('src/b/consumer.ts'))!;
    expect(utilsSlice).toBeDefined();
    expect(consumerSlice).toBeDefined();
    if (utilsSlice.id !== consumerSlice.id) {
      expect(consumerSlice.depends_on_slices).toContain(utilsSlice.id);
    }

    // A.2: split :strict member with newly added member.parity_files places file on slice-01 so cutting slice-01 passes check-slice
    const a2 = initBaseRepo();
    writeFileRel(a2.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['src/**'], strict_globs: ['src/core/shared.ts'], test_globs: ['tests/**/*.test.ts'] },
      ci_parity: { globs: ['tests/**/*.test.ts'], require_per_slice: true },
      member_map: [{ id: 'core', paths: ['src/core/**'], parity_files: ['tests/core.test.ts'] }],
    }));
    commitAll(a2.repo, 'base');
    git(a2.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(a2.repo, 'src/core/shared.ts', 'export const s = 1;\n');
    writeFileRel(a2.repo, 'src/core/impl.ts', 'export const impl = 2;\n');
    writeFileRel(a2.repo, 'tests/core.test.ts', 'export const t = 1;\n');
    commitAll(a2.repo, 'trunk strict split + new parity');
    git(a2.repo, ['checkout', '-q', 'main']);

    const planA2 = runPort(['plan', '--json'], { cwd: a2.repo, stateRoot: a2.stateRoot });
    expect(planA2.status).toBe(0);
    const slicesA2 = JSON.parse(planA2.stdout).result.slices as Array<{ id: string; strict: boolean; files: string[]; parity_files: string[]; depends_on_slices: string[] }>;
    expect(slicesA2.length).toBe(2);
    // First emitted slice owns the newly added member.parity_files entry in both files and parity_files,
    // and the second slice depends on the first so cutting slices in order passes check-slice.
    expect(slicesA2[0]!.files).toContain('tests/core.test.ts');
    expect(slicesA2[0]!.parity_files).toContain('tests/core.test.ts');
    expect(slicesA2[1]!.parity_files).toContain('tests/core.test.ts');
    expect(slicesA2[1]!.depends_on_slices).toContain(slicesA2[0]!.id);

    // A.3: touching one ci_parity file does NOT disable Tier 3 stem discovery for other modified source files
    const a3 = initBaseRepo();
    writeFileRel(a3.repo, 'crates/alpha.rs', 'pub fn a() -> i32 { 1 }\n');
    writeFileRel(a3.repo, 'crates/beta.rs', 'pub fn b() -> i32 { 1 }\n');
    writeFileRel(a3.repo, 'tests/parity/alpha.test.ts', 'export const aTest = 1;\n');
    writeFileRel(a3.repo, 'tests/parity/beta.test.ts', 'export const bTest = 1;\n');
    writeFileRel(a3.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'], test_globs: ['tests/**/*.test.ts'] },
      ci_parity: { globs: ['tests/parity/**/*.test.ts'], require_per_slice: true },
    }));
    commitAll(a3.repo, 'base');
    git(a3.repo, ['checkout', '-q', '-b', 'slice/ab']);
    writeFileRel(a3.repo, 'crates/alpha.rs', 'pub fn a() -> i32 { 2 }\n');
    writeFileRel(a3.repo, 'crates/beta.rs', 'pub fn b() -> i32 { 2 }\n');
    writeFileRel(a3.repo, 'tests/parity/beta.test.ts', 'export const bTest = 2;\n');
    commitAll(a3.repo, 'edit alpha+beta and beta test only');
    const chkA3 = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: a3.repo, stateRoot: a3.stateRoot });
    expect(chkA3.status).toBe(0);
    const reqA3 = JSON.parse(chkA3.stdout).result.required_parity_files as string[];
    expect(reqA3).toContain('tests/parity/alpha.test.ts');
    expect(reqA3).toContain('tests/parity/beta.test.ts');
  }, 30_000);

  test('review regressions B1: docs-only/deletion parity, Bun isolation, CI worktree safety, public-safe text, glob/worktree/sync/gap/deps/templates', () => {
    // B.2: enforceBunIsolation strips repeated --config, -c, --env-file and always prefixes --no-env-file
    const specA = { argv: ['bun', 'run', 'script.ts', '--no-env-file'] };
    const isoA = enforceBunIsolation(specA.argv, specA, 'base');
    expect(isoA[1]).toBe('--no-env-file');
    expect(isoA[2]?.startsWith('--config=')).toBe(true);
    const specB = { argv: ['bun', '--config=a.toml', '-c', 'b.toml', '--env-file=secret.env', 'test'] };
    const isoB = enforceBunIsolation(specB.argv, specB, 'candidate');
    expect(isoB.filter((a) => a.includes('a.toml') || a.includes('b.toml') || a.includes('secret.env'))).toEqual([]);
    expect(isoB[1]).toBe('--no-env-file');
    // Expanded candidate filename "--config=evil.toml" cannot masquerade as base --config
    const specC = { argv: ['bun', 'test', '{files}'] };
    const isoC = enforceBunIsolation(['bun', 'test', '--config=evil.toml'], specC, 'base');
    expect(isoC[1]).toBe('--no-env-file');
    expect(isoC[2]?.startsWith('--config=')).toBe(true);

    // B.4: --public-safe sanitizes text-mode renderers and footers
    const fakeRoot = path.resolve(os.tmpdir(), 'secret-workspace');
    const rendered = renderCheckSliceText(
      {
        head_ref: 'feat/@victim-<script>x</script>',
        head_sha: '0123456789abcdef',
        tree_oid: 'abcdef0123456789',
        merge_base: '1111111111111111',
        behind_base: 0,
        max_base_behind: 0,
        cap_source_lines: 100,
        line_count_mode: 'added',
        source_lines: 10,
        excluded_lines: 0,
        strict: false,
        strict_paths: [],
        changed_files: [],
        required_parity_files: [fakeRoot + '/<!--evil-->/a.test.ts'],
        missing_parity_files: [],
        required_arms: ['default'],
        missing_arms: [],
        uncountable_sources: [],
        blob_reverts: [],
        unexplained_deletions: [],
        acknowledged_deletions: [],
        acknowledged_reverts: [],
        parity_executed: true,
        arm_results: [{
          arm: 'default',
          files_requested: ['a.test.ts'],
          files_executed: [fakeRoot + '/@admin/a.test.ts'],
          executed_cases: 1,
          passed_cases: 1,
          skipped_cases: 0,
          failed_cases: 0,
          ok: true,
        }],
      },
      { publicSafe: true, repoRoot: fakeRoot },
    );
    expect(rendered).not.toContain(fakeRoot);
    expect(rendered).not.toContain('<script>');
    expect(rendered).not.toContain('<!--evil-->');
    expect(rendered).toContain('`@victim`');
    expect(rendered).toContain('`@admin`');
    const footer = formatFooter({
      command: 'check-slice',
      status: 'ok',
      configSource: 'worktree:' + fakeRoot + '/@owner/.gstack/port.json',
      trust: 'worktree',
      refs: { base: 'main', base_sha: '111111111111', trunk: 'port/main', trunk_sha: null, shallow: false },
      sanOpts: { publicSafe: true, repoRoot: fakeRoot },
    });
    expect(footer).not.toContain(fakeRoot);
    expect(footer).toContain('`@owner`');

    // B.7: trailing-slash wildcard globs & fail-closed listWorktrees
    expect(globMatch('packages/foo/src/a.ts', 'packages/*/src/')).toBe(true);
    expect(globMatch('db/migrations/001.sql', '**/migrations/')).toBe(true);
    const badDir = makeTempDir('gstack-port-not-git-');
    expect(() => listWorktrees(badDir)).toThrow();

    // B.10: diffGapRows catches safe -> refused regression and ignores newly added safe rows
    const gd = diffGapRows(
      [{ path: 'src/a.rs', symbol: 'f', member: 'core', callee: 'raw', count: 1, status: 'safe' }],
      [
        { path: 'src/a.rs', symbol: 'f', member: 'core', callee: 'raw', count: 1, status: 'refused' },
        { path: 'src/b.rs', symbol: 'g', member: 'core', callee: 'ok', count: 1, status: 'safe' },
      ],
    );
    expect(gd.added.map((r) => r.path)).toEqual(['src/a.rs']);

    // B.10: workflow templates use --config-env (no token in git -c argv)
    const sliceYml = fs.readFileSync(path.join(ROOT, 'port', 'templates', 'port-slice-pr.yml'), 'utf8');
    const schedYml = fs.readFileSync(path.join(ROOT, 'port', 'templates', 'port-status-schedule.yml'), 'utf8');
    expect(sliceYml).toContain('--config-env="http.https://github.com/.extraheader=GIT_AUTH_HEADER"');
    expect(sliceYml).not.toContain('git -c "http.https://github.com/.extraheader=');
    expect(schedYml).toContain('--config-env="http.https://github.com/.extraheader=GIT_AUTH_HEADER"');
    expect(schedYml).not.toContain('git -c "http.https://github.com/.extraheader=');

    // B.1 + B.3 + B.10: docs-only PR passes --run-parity; deletion-only under added requires parity;
    // untrusted worktree directory at .gstack/port.json does not break --ci; missing base parity_test_cmd still fails oversized
    const r = initBaseRepo();
    writeFileRel(r.repo, 'crates/parser.rs', 'pub fn a() -> i32 { 1 }\npub fn b() -> i32 { 2 }\n');
    writeFileRel(r.repo, 'tests/parser.test.ts', 'export const ok = 1;\n');
    writeFileRel(r.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'], test_globs: ['tests/**/*.test.ts'] },
      limits: { cap_source_lines: 5, line_count_mode: 'added' },
      ci_parity: { globs: ['tests/**/*.test.ts'], require_per_slice: true },
      commands: {
        parity_test_cmd: { argv: ['bun', '-e', 'if (!process.argv[1]) process.exit(1); console.log(process.argv[1] + ":"); console.log("1 pass"); console.log("0 fail");', '{file}'] },
      },
    }));
    commitAll(r.repo, 'base');

    // Docs-only PR + corrupted directory at .gstack/port.json in worktree under --ci
    git(r.repo, ['checkout', '-q', '-b', 'slice/docs-only']);
    writeFileRel(r.repo, 'README.md', '# docs update\n');
    commitAll(r.repo, 'docs only');
    fs.rmSync(path.join(r.repo, '.gstack', 'port.json'));
    fs.mkdirSync(path.join(r.repo, '.gstack', 'port.json'));
    const docsCi = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--run-parity', '--allow-repo-commands', '--json'], {
      cwd: r.repo,
      stateRoot: r.stateRoot,
    });
    expect(docsCi.status).toBe(0);
    expect(JSON.parse(docsCi.stdout).result.parity_executed).toBe(false);
    fs.rmSync(path.join(r.repo, '.gstack', 'port.json'), { recursive: true, force: true });
    git(r.repo, ['checkout', '-q', '--', '.gstack/port.json']);

    // Deletion-only slice under line_count_mode=added still requires parity
    git(r.repo, ['checkout', '-q', 'main']);
    git(r.repo, ['checkout', '-q', '-b', 'slice/delete-only']);
    writeFileRel(r.repo, 'crates/parser.rs', 'pub fn a() -> i32 { 1 }\n'); // pure line deletion (0 added!)
    commitAll(r.repo, 'delete line in crates/parser.rs only');
    const delChk = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: r.repo, stateRoot: r.stateRoot });
    expect(delChk.status).toBe(0); // parser.test.ts stem-matches crates/parser.rs
    // Remove parser.test.ts from base to confirm deletion without parity fails with PORT_SLICE_MISSING_PARITY
    git(r.repo, ['checkout', '-q', 'main']);
    git(r.repo, ['rm', '-q', 'tests/parser.test.ts']);
    commitAll(r.repo, 'drop tests/parser.test.ts');
    git(r.repo, ['checkout', '-q', '-b', 'slice/del-no-parity']);
    writeFileRel(r.repo, 'crates/parser.rs', 'pub fn a() -> i32 { 1 }\n'); // pure line deletion (0 added!)
    commitAll(r.repo, 'pure line deletion');
    const delFail = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: r.repo, stateRoot: r.stateRoot });
    expect(delFail.status).toBe(1);
    expect(JSON.parse(delFail.stdout).error.code).toBe('PORT_SLICE_MISSING_PARITY');

    // Missing base parity_test_cmd under --ci --run-parity STILL rejects oversized slices
    git(r.repo, ['checkout', '-q', 'main']);
    writeFileRel(r.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'] },
      limits: { cap_source_lines: 2 },
    }));
    commitAll(r.repo, 'base without parity_test_cmd');
    git(r.repo, ['checkout', '-q', '-b', 'slice/oversize']);
    writeFileRel(r.repo, 'crates/big.rs', 'a\nb\nc\nd\ne\n');
    commitAll(r.repo, 'oversize');
    const overCi = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--run-parity', '--allow-repo-commands', '--json'], {
      cwd: r.repo,
      stateRoot: r.stateRoot,
    });
    expect(overCi.status).toBe(1);
    expect(JSON.parse(overCi.stdout).error.code).toBe('PORT_SLICE_OVERSIZED');

    // B.10: plan runs deps_cmd in detached trunk worktree (dirty local analyzer ignored)
    const dp = initBaseRepo();
    writeFileRel(dp.repo, 'scripts/deps.ts', 'console.log(JSON.stringify({ edges: [{ from: "b", to: "a" }] }));\n');
    writeFileRel(dp.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['src/**'] },
      member_map: [
        { id: 'a', paths: ['src/a/**'] },
        { id: 'b', paths: ['src/b/**'] },
      ],
      commands: { deps_cmd: { argv: ['bun', 'scripts/deps.ts'] } },
    }));
    commitAll(dp.repo, 'base deps');
    git(dp.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(dp.repo, 'src/a/x.ts', 'export const a = 1;\n');
    writeFileRel(dp.repo, 'src/b/y.ts', 'export const b = 2;\n');
    commitAll(dp.repo, 'trunk');
    // Corrupt live checkout script (uncommitted) to flip edge direction
    writeFileRel(dp.repo, 'scripts/deps.ts', 'console.log(JSON.stringify({ edges: [{ from: "a", to: "b" }] }));\n');
    const planDp = runPort(['plan', '--allow-repo-commands', '--cap', '1', '--json'], { cwd: dp.repo, stateRoot: dp.stateRoot });
    expect(planDp.status).toBe(0);
    const slicesDp = JSON.parse(planDp.stdout).result.slices as Array<{ members: string[] }>;
    expect(slicesDp[0]!.members).toEqual(['a']);
    expect(slicesDp[1]!.members).toEqual(['b']);

    // B.8: sync --materialize-conflicts rejects HEAD !== trunkOld without leaving MERGE_HEAD
    const bareS = makeTempDir('gstack-port-mat-bare-');
    git(bareS, ['init', '--bare', '-q']);
    const ms = initBaseRepo();
    writeFileRel(ms.repo, 'shared.txt', 'v0\n');
    writeFileRel(ms.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'], shared_paths: ['shared.txt'] },
    }));
    commitAll(ms.repo, 'base');
    git(ms.repo, ['remote', 'add', 'origin', bareS]);
    git(ms.repo, ['push', '-q', 'origin', 'main']);
    git(ms.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(ms.repo, 'crates/p.rs', 'fn p() {}\n');
    commitAll(ms.repo, 'local trunk');
    const localTrunkSha = git(ms.repo, ['rev-parse', 'HEAD']);
    writeFileRel(ms.repo, 'shared.txt', 'trunk-remote\n');
    commitAll(ms.repo, 'remote trunk ahead');
    git(ms.repo, ['push', '-q', 'origin', 'port/main']);
    git(ms.repo, ['reset', '--hard', '-q', localTrunkSha]);
    git(ms.repo, ['checkout', '-q', 'main']);
    writeFileRel(ms.repo, 'shared.txt', 'base-edit\n');
    commitAll(ms.repo, 'base conflict');
    git(ms.repo, ['checkout', '-q', 'port/main']);
    const matFail = runPort(['sync', '--trunk', 'origin/port/main', '--materialize-conflicts', '--json'], {
      cwd: ms.repo,
      stateRoot: ms.stateRoot,
    });
    expect(matFail.status).toBe(2);
    expect(fs.existsSync(path.join(ms.repo, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(git(ms.repo, ['status', '--porcelain'])).toBe('');
  }, 45_000);

  test('review regressions B2: parity report spoofing/parsing, audit symlink/pytest-5/baseline coverage, receipt base_oid & strict rename', () => {
    // B.5: inline PORT_PARITY_REPORT cannot override real runner output with skip; nonnumeric fails closed
    const spoofed = parseParityTestSummary(
      Buffer.from('tests/a.test.ts:\nPORT_PARITY_REPORT:{"executed_cases":1,"passed_cases":1,"skipped_cases":0,"failed_cases":0,"files_executed":["tests/a.test.ts"]}\n(skip) skipped [0ms]\n 0 pass\n 1 skip\n 0 fail\n'),
      0,
      ['tests/a.test.ts'],
    );
    expect(spoofed.skippedCases).toBe(1);
    expect(spoofed.passedCases).toBe(0);

    const malformed = parseParityTestSummary(
      Buffer.from('{"executed_cases":1,"passed_cases":1,"failed_cases":"unknown","files_executed":["tests/a.test.ts"]}'),
      0,
      ['tests/a.test.ts'],
    );
    expect(malformed.executedCases).toBe(0);
    expect(malformed.failedCases).toBe(1);

    // Vitest summary ignores log text "1 failed"; Go verbose ignores "0 failed rows"; Cargo 0-test binary omitted; Bun empty file omitted & todo counted
    const vitest = parseParityTestSummary(
      Buffer.from('stdout log: 1 failed check handled\nTests  3 passed (3)\n'),
      0,
      ['tests/v.test.ts'],
    );
    expect(vitest.passedCases).toBe(3);
    expect(vitest.failedCases).toBe(0);

    const goLog = parseParityTestSummary(
      Buffer.from('=== RUN   TestOk\n    checked 0 failed rows\n--- PASS: TestOk (0.00s)\nok  \texample.com/pkg\t0.01s\n'),
      0,
      ['pkg/a_test.go'],
    );
    expect(goLog.passedCases).toBe(1);
    expect(goLog.failedCases).toBe(0);

    const cargoZeroBin = parseParityTestSummary(
      Buffer.from('     Running tests/a.rs (target/a)\ntest result: ok. 2 passed; 0 failed; 0 ignored\n     Running tests/b.rs (target/b)\ntest result: ok. 0 passed; 0 failed; 0 ignored\n'),
      0,
      ['tests/a.rs', 'tests/b.rs'],
    );
    expect(cargoZeroBin.filesExecuted).toEqual(['tests/a.rs']);

    const bunEmptyAndTodo = parseParityTestSummary(
      Buffer.from('tests/a.test.ts:\n(pass) works [1ms]\n(todo) later\ntests/empty.test.ts:\n 1 pass\n 1 todo\n 0 fail\n'),
      0,
      ['tests/a.test.ts', 'tests/empty.test.ts'],
    );
    expect(bunEmptyAndTodo.filesExecuted).toEqual(['tests/a.test.ts']);
    expect(bunEmptyAndTodo.skippedCases).toBe(1);

    // B.9: receipt rejects changed base_oid AND strict member rename out mixes with non-strict
    const b9 = initBaseRepo();
    writeFileRel(b9.repo, 'crates/strict/s.rs', 'pub fn s() -> i32 { 1 }\n');
    writeFileRel(b9.repo, 'crates/other/o.rs', 'pub fn o() -> i32 { 1 }\n');
    writeFileRel(b9.repo, 'tests/s.test.ts', 'export const t = 1;\n');
    writeFileRel(b9.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'], test_globs: ['tests/**/*.test.ts'] },
      ci_parity: { globs: ['tests/**/*.test.ts'], require_per_slice: true },
      member_map: [{ id: 'strict-mod', paths: ['crates/strict/**'], strict: true, parity_files: ['tests/s.test.ts'] }],
      commands: {
        parity_test_cmd: { argv: ['bun', '-e', 'console.log("tests/s.test.ts:"); console.log("(pass) ok"); console.log("1 pass"); console.log("0 fail");'] },
      },
    }));
    commitAll(b9.repo, 'base');
    git(b9.repo, ['checkout', '-q', '-b', 'slice/rename-out']);
    git(b9.repo, ['mv', 'crates/strict/s.rs', 'crates/other/moved.rs']);
    writeFileRel(b9.repo, 'crates/other/o.rs', 'pub fn o() -> i32 { 2 }\n');
    commitAll(b9.repo, 'rename out of strict member + non-strict edit');
    const renChk = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: b9.repo, stateRoot: b9.stateRoot });
    expect(renChk.status).toBe(1);
    expect(JSON.parse(renChk.stdout).error.code).toBe('PORT_SLICE_STRICT_MIXED');

    // Receipt bound to base_oid: advancing main invalidates prior receipt
    git(b9.repo, ['checkout', '-q', 'main']);
    git(b9.repo, ['checkout', '-q', '-b', 'slice/receipt-base']);
    writeFileRel(b9.repo, 'crates/strict/s.rs', 'pub fn s() -> i32 { 2 }\n');
    commitAll(b9.repo, 'strict edit');
    const runRec = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--run-parity', '--allow-repo-commands', '--json'], {
      cwd: b9.repo,
      stateRoot: b9.stateRoot,
    });
    expect(runRec.status).toBe(0);
    const receiptPath = JSON.parse(runRec.stdout).result.receipt_path as string;
    git(b9.repo, ['checkout', '-q', 'main']);
    writeFileRel(b9.repo, 'README.md', 'advance base\n');
    commitAll(b9.repo, 'advance main');
    const staleRec = runPort(['check-slice', '--base', 'main', '--head', 'slice/receipt-base', '--receipt', receiptPath, '--json'], {
      cwd: b9.repo,
      stateRoot: b9.stateRoot,
    });
    expect(staleRec.status).toBe(2);
    expect(JSON.parse(staleRec.stdout).error.code).toBe('PORT_UNTRUSTED_RECEIPT');

    // B.6: audit rejects symlink/delete patch cleanly, classifies pytest exit 5 as unbuildable, and checks baseline filesExecuted
    const b6 = initBaseRepo();
    writeFileRel(b6.repo, 'crates/a.rs', 'pub fn a() -> i32 { 1 }\n');
    writeFileRel(b6.repo, 'tests/a.test.ts', 'export const a = 1;\n');
    writeFileRel(b6.repo, 'tests/b.test.ts', 'export const b = 1;\n');
    writeFileRel(b6.repo, '.gstack/mutants.json', JSON.stringify({
      mutants: [
        {
          id: 'm-symlink',
          file: 'crates/a.rs',
          patch: 'diff --git a/crates/a.rs b/crates/a.rs\ndeleted file mode 100644\n--- a/crates/a.rs\n+++ /dev/null\n@@ -1 +0,0 @@\n-pub fn a() -> i32 { 1 }\ndiff --git a/crates/a.rs b/crates/a.rs\nnew file mode 120000\n--- /dev/null\n+++ b/crates/a.rs\n@@ -0,0 +1 @@\n+/etc/hosts\n',
        },
        {
          id: 'm-pytest5',
          file: 'crates/a.rs',
          find: '1',
          replace: '99',
        },
      ],
    }));
    writeFileRel(b6.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'], test_globs: ['tests/**/*.test.ts'] },
      ci_parity: { globs: ['tests/**/*.test.ts'] },
      audit: { mutants_file: '.gstack/mutants.json' },
      commands: {
        // Baseline fails when tests/b.test.ts is NOT reported in filesExecuted
        parity_test_cmd: {
          argv: ['bun', '-e', 'if (require("fs").readFileSync("crates/a.rs","utf8").includes("99")) { console.log("collected 0 items"); console.log("no tests ran"); process.exit(5); } console.log("tests/a.test.ts:"); console.log("(pass) ok"); console.log("1 pass"); console.log("0 fail");'],
        },
      },
    }));
    commitAll(b6.repo, 'audit base missing b.test.ts');
    const baseMissing = runPort(['audit', '--allow-repo-commands', '--json'], { cwd: b6.repo, stateRoot: b6.stateRoot });
    expect(baseMissing.status).toBe(3);
    expect(JSON.parse(baseMissing.stdout).error.code).toBe('PORT_AUDIT_BASELINE_FAILED');

    // Now cover both files on baseline and verify symlink mutant is stale + pytest exit 5 is unbuildable (NOT caught, NOT exit 70)
    writeFileRel(b6.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'], test_globs: ['tests/**/*.test.ts'] },
      ci_parity: { globs: ['tests/**/*.test.ts'] },
      audit: { mutants_file: '.gstack/mutants.json' },
      commands: {
        parity_test_cmd: {
          argv: ['bun', '-e', 'if (require("fs").readFileSync("crates/a.rs","utf8").includes("99")) { console.log("collected 0 items"); console.log("no tests ran"); process.exit(5); } console.log("tests/a.test.ts:"); console.log("(pass) ok"); console.log("tests/b.test.ts:"); console.log("(pass) ok"); console.log("2 pass"); console.log("0 fail");'],
        },
      },
    }));
    commitAll(b6.repo, 'audit base full coverage');
    const audRes = runPort(['audit', '--allow-repo-commands', '--json'], { cwd: b6.repo, stateRoot: b6.stateRoot });
    expect(audRes.status).toBe(4);
    const audJ = JSON.parse(audRes.stdout).result;
    const byId = new Map((audJ.verdicts as Array<{ id: string; status: string }>).map((v) => [v.id, v.status]));
    expect(byId.get('m-symlink')).toBe('stale');
    expect(byId.get('m-pytest5')).toBe('unbuildable');
    expect(audJ.caught).toBe(0);
  }, 45_000);

  test('review regressions C: Cargo split streams, unittest skips, JSON+stderr, audit evidence, headerless selector, CI parity cmd, key redaction, merge-base, rename, deleted parity, status ref/overlap, deps schema, mixed-strict SCC', () => {
    // #1: Real Cargo writes Running headers on stderr and test result lines on stdout
    const cargoSingle = parseParityTestSummary(
      Buffer.from('\nrunning 1 test\ntest t_add ... ok\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n'),
      0,
      ['tests/parity.rs'],
      Buffer.from('    Finished `test` profile [unoptimized + debuginfo] target(s) in 0.01s\n     Running tests/parity.rs (target/debug/deps/parity-abc)\n'),
    );
    expect(cargoSingle.filesExecuted).toEqual(['tests/parity.rs']);
    expect(cargoSingle.passedCases).toBe(1);

    const cargoMulti = parseParityTestSummary(
      Buffer.from([
        'running 0 tests',
        'test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out',
        'running 2 tests',
        'test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out',
        'running 0 tests',
        'test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out',
        'running 1 test',
        'test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out',
      ].join('\n')),
      0,
      ['tests/a.rs', 'tests/b.rs'],
      Buffer.from([
        '     Running unittests src/lib.rs (target/debug/deps/demo-1)',
        '     Running tests/a.rs (target/debug/deps/a-2)',
        '     Running tests/b.rs (target/debug/deps/b-3)',
        '   Doc-tests demo',
      ].join('\n')),
    );
    expect(cargoMulti.filesExecuted).toEqual(['tests/a.rs']);
    expect(cargoMulti.passedCases).toBe(3);

    // #3: Python unittest OK (skipped=1) must earn 0 passes and record skippedCases=1
    const uniSkip = parseParityTestSummary(
      Buffer.from(''),
      0,
      ['tests/test_parity.py'],
      Buffer.from('s\n----------------------------------------------------------------------\nRan 1 test in 0.000s\n\nOK (skipped=1)\n'),
    );
    expect(uniSkip.executedCases).toBe(1);
    expect(uniSkip.passedCases).toBe(0);
    expect(uniSkip.skippedCases).toBe(1);
    const uniPass = parseParityTestSummary(
      Buffer.from(''),
      0,
      ['tests/test_parity.py'],
      Buffer.from('..\n----------------------------------------------------------------------\nRan 2 tests in 0.001s\n\nOK\n'),
    );
    expect(uniPass.executedCases).toBe(2);
    expect(uniPass.passedCases).toBe(2);
    expect(uniPass.skippedCases).toBe(0);

    // #4: Pure JSON stdout cannot override contradictory runner output on stderr
    const jsonMasked = parseParityTestSummary(
      Buffer.from(JSON.stringify({ files_executed: ['tests/a.test.ts'], executed_cases: 1, passed_cases: 1, skipped_cases: 0, failed_cases: 0 })),
      0,
      ['tests/a.test.ts'],
      Buffer.from('tests/a.test.ts:\n(skip) skipped case\n 0 pass\n 1 skip\n 0 fail\n'),
    );
    expect(jsonMasked.structured).toBe(false);
    expect(jsonMasked.passedCases).toBe(0);
    expect(jsonMasked.skippedCases).toBe(1);

    // #6: Headerless single-file fallback does NOT credit unselected file when command has no {file}/{files}
    const unselected = parseParityTestSummary(
      Buffer.from('1 passed in 0.01s\n'),
      0,
      ['tests/parity_target.py'],
      undefined,
      { commandSelectsFiles: false },
    );
    expect(unselected.passedCases).toBe(1);
    expect(unselected.filesExecuted).toEqual([]);

    // #8: sanitizeValue redacts object keys as well as values (e.g. gap_cmd extra_columns)
    const sampleCol = ['gh', 'p_', '0123456789'.repeat(3), 'abcdef'].join('');
    const scrubbedObj = sanitizeValue(
      { extra_columns: { [sampleCol]: 'ok', '@victim': 'val', '<script>x</script>': 'y' } },
      { publicSafe: true },
    );
    const serializedScrub = JSON.stringify(scrubbedObj);
    expect(serializedScrub).not.toContain(sampleCol);
    expect(serializedScrub).not.toContain('<script>');
    expect(serializedScrub).toContain('`@victim`');

    // #2 + #7 + #9 + #10: check-slice regressions in one scratch repo
    const cs = initBaseRepo();
    writeFileRel(cs.repo, 'crates/math.rs', 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n');
    writeFileRel(cs.repo, 'tests/math.test.ts', 'export const m = 1;\n');
    writeFileRel(cs.repo, 'tests/obsolete.test.ts', 'export const o = 1;\n');
    writeFileRel(cs.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'], test_globs: ['tests/**/*.test.ts'], fixture_globs: ['fixtures/**'] },
      ci_parity: { globs: ['tests/**/*.test.ts'], require_per_slice: true },
      commands: {
        parity_test_cmd: { argv: ['bun', '-e', 'console.log(process.argv[1] + ":"); console.log("(pass) ok"); console.log("1 pass"); console.log("0 fail");', '{file}'] },
      },
    }));
    commitAll(cs.repo, 'base cs');

    // #2: Deleting an orphaned CI parity test file refuses without Port-Delete-Reason trailer, and passes both static and --run-parity with trailer
    git(cs.repo, ['checkout', '-q', '-b', 'slice/delete-obsolete-test']);
    git(cs.repo, ['rm', '-q', 'tests/obsolete.test.ts']);
    commitAll(cs.repo, 'remove obsolete parity test');
    const delTestRefused = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: cs.repo, stateRoot: cs.stateRoot });
    expect(delTestRefused.status).toBe(1);
    expect(JSON.parse(delTestRefused.stdout).error.code).toBe('PORT_SLICE_UNEXPLAINED_DELETE');
    git(cs.repo, ['commit', '--amend', '-q', '-m', 'remove obsolete parity test\n\nPort-Delete-Reason: tests/obsolete.test.ts -- retired orphaned parity fixture']);
    const delTestStatic = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: cs.repo, stateRoot: cs.stateRoot });
    expect(delTestStatic.status).toBe(0);
    expect(JSON.parse(delTestStatic.stdout).result.acknowledged_deletions.map((a: { path: string }) => a.path)).toEqual(['tests/obsolete.test.ts']);
    const delTestParity = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--run-parity', '--allow-repo-commands', '--json'], {
      cwd: cs.repo,
      stateRoot: cs.stateRoot,
    });
    expect(delTestParity.status).toBe(0);

    // #10: Renaming counted source crates/math.rs -> fixtures/math.rs still requires parity for removed source
    git(cs.repo, ['checkout', '-q', 'main']);
    git(cs.repo, ['rm', '-q', 'tests/math.test.ts']);
    commitAll(cs.repo, 'drop math test');
    git(cs.repo, ['checkout', '-q', '-b', 'slice/rename-to-fixture']);
    fs.mkdirSync(path.join(cs.repo, 'fixtures'), { recursive: true });
    git(cs.repo, ['mv', 'crates/math.rs', 'fixtures/math.rs']);
    commitAll(cs.repo, 'rename source to excluded fixture');
    const renFix = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: cs.repo, stateRoot: cs.stateRoot });
    expect(renFix.status).toBe(1);
    expect(JSON.parse(renFix.stdout).error.code).toBe('PORT_SLICE_MISSING_PARITY');

    // #7: --ci --run-parity with required parity files and NO base parity_test_cmd fails closed (PORT_CONFIG_INVALID)
    git(cs.repo, ['checkout', '-q', 'main']);
    writeFileRel(cs.repo, 'tests/math.test.ts', 'export const m = 1;\n');
    writeFileRel(cs.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'], test_globs: ['tests/**/*.test.ts'] },
      ci_parity: { globs: ['tests/**/*.test.ts'], require_per_slice: true },
    }));
    commitAll(cs.repo, 'base without parity_test_cmd but requiring parity');
    git(cs.repo, ['checkout', '-q', '-b', 'slice/needs-runner']);
    writeFileRel(cs.repo, 'crates/math.rs', 'pub fn add(a: i32, b: i32) -> i32 { a + b + 0 }\n');
    commitAll(cs.repo, 'edit math');
    const noRunnerCi = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--run-parity', '--allow-repo-commands', '--json'], {
      cwd: cs.repo,
      stateRoot: cs.stateRoot,
    });
    expect(noRunnerCi.status).toBe(2);
    expect(JSON.parse(noRunnerCi.stdout).error.code).toBe('PORT_CONFIG_INVALID');

    // #9: Unrelated orphan branch (no merge-base) fails closed with PORT_SHALLOW_CLONE
    git(cs.repo, ['checkout', '-q', '--orphan', 'slice/orphan']);
    git(cs.repo, ['rm', '-rf', '-q', '.']);
    writeFileRel(cs.repo, 'README.md', 'orphan\n');
    commitAll(cs.repo, 'orphan commit');
    const orphanRes = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: cs.repo, stateRoot: cs.stateRoot });
    expect(orphanRes.status).toBe(2);
    expect(JSON.parse(orphanRes.stdout).error.code).toBe('PORT_SHALLOW_CLONE');

    // #5: Audit classifies unexplained nonzero exits (silent exit 2, ENOSPC) as unbuildable, NOT caught
    const au = initBaseRepo();
    writeFileRel(au.repo, 'crates/a.rs', 'pub fn a() -> i32 { 1 }\n');
    writeFileRel(au.repo, 'tests/a.test.ts', 'export const t = 1;\n');
    writeFileRel(au.repo, '.gstack/mutants.json', JSON.stringify({
      mutants: [
        { id: 'm-silent', file: 'crates/a.rs', find: '1', replace: '2' },
        { id: 'm-enospc', file: 'crates/a.rs', find: '1', replace: '3' },
      ],
    }));
    writeFileRel(au.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['crates/**'], test_globs: ['tests/**/*.test.ts'] },
      ci_parity: { globs: ['tests/**/*.test.ts'] },
      audit: { mutants_file: '.gstack/mutants.json' },
      commands: {
        parity_test_cmd: {
          argv: [
            'bun',
            '-e',
            'const src = require("fs").readFileSync("crates/a.rs","utf8"); if (src.includes("{ 2 }")) process.exit(2); if (src.includes("{ 3 }")) { console.error("No space left on device"); process.exit(1); } console.log("tests/a.test.ts:"); console.log("(pass) ok"); console.log("1 pass"); console.log("0 fail");',
          ],
        },
      },
    }));
    commitAll(au.repo, 'audit unexplained exit base');
    const auUnexp = runPort(['audit', '--allow-repo-commands', '--json'], { cwd: au.repo, stateRoot: au.stateRoot });
    expect(auUnexp.status).toBe(4);
    const auUnexpJ = JSON.parse(auUnexp.stdout).result;
    expect(auUnexpJ.caught).toBe(0);
    expect(auUnexpJ.unbuildable).toBe(2);

    // #12 + #13: plan rejects null/invalid deps_cmd schema AND mixed-strict dependency cycles
    const pl = initBaseRepo();
    writeFileRel(pl.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['src/**'] },
      member_map: [
        { id: 'ordinary', paths: ['src/ordinary.ts'] },
        { id: 'strict-mod', paths: ['src/strict.ts'], strict: true },
      ],
      commands: { deps_cmd: { argv: ['bun', '-e', 'console.log("null")'] } },
    }));
    commitAll(pl.repo, 'plan null deps base');
    git(pl.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(pl.repo, 'src/ordinary.ts', 'export const a = 1;\n');
    writeFileRel(pl.repo, 'src/strict.ts', 'export const b = 2;\n');
    commitAll(pl.repo, 'trunk two files');
    const nullDeps = runPort(['plan', '--allow-repo-commands', '--json'], { cwd: pl.repo, stateRoot: pl.stateRoot });
    expect(nullDeps.status).toBe(3);
    expect(JSON.parse(nullDeps.stdout).error.code).toBe('PORT_ADAPTER_FAILED');

    // Now configure a mixed-strict cycle (ordinary <-> strict-mod) under cap -> PORT_SLICE_STRICT_MIXED with cycle_break
    git(pl.repo, ['checkout', '-q', 'main']);
    writeFileRel(pl.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['src/**'] },
      member_map: [
        { id: 'ordinary', paths: ['src/ordinary.ts'], depends_on: ['strict-mod'] },
        { id: 'strict-mod', paths: ['src/strict.ts'], strict: true, depends_on: ['ordinary'] },
      ],
      limits: { cap_source_lines: 100 },
    }));
    commitAll(pl.repo, 'mixed strict cycle config');
    const mixedScc = runPort(['plan', '--json'], { cwd: pl.repo, stateRoot: pl.stateRoot });
    expect(mixedScc.status).toBe(1);
    const mixedSccJ = JSON.parse(mixedScc.stdout);
    expect(mixedSccJ.error.code).toBe('PORT_SLICE_STRICT_MIXED');
    expect(mixedSccJ.result.mixed_strict_sccs?.length).toBe(1);

    // #14: status does NOT double-count files matching both port_paths and shared_paths
    const st = initBaseRepo();
    writeFileRel(st.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['src/**'], shared_paths: ['src/shared/**'] },
      limits: { cap_source_lines: 5, gap_warn_slices: 2 },
    }));
    commitAll(st.repo, 'overlap status base');
    git(st.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(st.repo, 'src/shared/core.ts', 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 5;\n');
    commitAll(st.repo, '5-line overlapping file');
    const stOverlap = runPort(['status', '--open-source', 'none', '--json'], { cwd: st.repo, stateRoot: st.stateRoot });
    expect(stOverlap.status).toBe(0);
    const stOverlapJ = JSON.parse(stOverlap.stdout).result;
    expect(stOverlapJ.gap.port_paths.source_lines).toBe(5);
    expect(stOverlapJ.gap.shared_paths.source_lines).toBe(5);
    expect(stOverlapJ.unlanded_slices).toBe(1);

    // #11: Failed git for-each-ref (non-git dir OR broken slice ref) returns open_slices=null, source=unknown, open_cap_cleared=false
    const nonGit = makeTempDir('gstack-port-nongit-');
    const failedEnum = resolveOpenSlices(
      nonGit,
      {
        trunkRef: 'port/main',
        baseRef: 'main',
        config: { trunk_branch: 'port/main', base_branch: 'main' },
      } as Parameters<typeof resolveOpenSlices>[1],
      { openSourceMode: 'local_branches' },
    );
    expect(failedEnum).toEqual({ count: null, source: 'unknown' });
    fs.mkdirSync(path.join(st.repo, '.git', 'refs', 'heads', 'slice'), { recursive: true });
    fs.writeFileSync(path.join(st.repo, '.git', 'refs', 'heads', 'slice', 'broken'), 'not-a-valid-oid\n');
    const stBrokenRef = runPort(['status', '--open-source', 'local_branches', '--json'], { cwd: st.repo, stateRoot: st.stateRoot });
    expect(stBrokenRef.status).toBe(0);
    const stBrokenJ = JSON.parse(stBrokenRef.stdout).result;
    expect(stBrokenJ.open_slices).toBeNull();
    expect(stBrokenJ.open_source).toBe('unknown');
    expect(stBrokenJ.open_cap_cleared).toBe(false);
  }, 45_000);

  test('member-level hard/soft edges break false interface cycles while preserving true new-member and namespace dependencies', () => {
    // 1. Minimal 2-file repro: Engine adds b(), helper.ts imports type { Engine } and only calls e.a(),
    //    engine.ts imports { helper } and calls helper(e) + e.b().
    //    With --trust worktree --cap 8, plan MUST return status=ok, 2 slices, helper BEFORE engine!
    const repro = initBaseRepo();
    writeFileRel(
      repro.repo,
      'src/engine.ts',
      'export interface Engine { a(): void; }\nexport const VERSION = 1;\n',
    );
    commitAll(repro.repo, 'base engine');

    git(repro.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(
      repro.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
      }),
    );
    writeFileRel(
      repro.repo,
      'src/helper.ts',
      "import type { Engine } from './engine';\nexport function helper(e: Engine): void {\n  e.a();\n}\nexport const HELPER_V = 1;\n",
    );
    writeFileRel(
      repro.repo,
      'src/engine.ts',
      "import { helper } from './helper';\nexport interface Engine { a(): void; b(): void; }\nexport const VERSION = 1;\nexport function run(e: Engine): void {\n  helper(e);\n  e.b();\n}\n",
    );
    commitAll(repro.repo, 'trunk adds helper and Engine.b');

    const planText = runPort(['plan', '--trust', 'worktree', '--cap', '8'], {
      cwd: repro.repo,
      stateRoot: repro.stateRoot,
    });
    expect(planText.status).toBe(0);
    expect(planText.stdout).toContain('PORT: cmd=plan status=ok');
    expect(planText.stderr).not.toContain('PORT_SLICE_SCC_OVERSIZED');

    const planJson = runPort(['plan', '--trust', 'worktree', '--cap', '8', '--json'], {
      cwd: repro.repo,
      stateRoot: repro.stateRoot,
    });
    expect(planJson.status).toBe(0);
    const plan = JSON.parse(planJson.stdout).result as {
      oversized_sccs: unknown[];
      slices: Array<{ id: string; files: string[]; depends_on_slices: string[] }>;
    };
    expect(plan.oversized_sccs).toEqual([]);
    expect(plan.slices.length).toBe(2);
    expect(plan.slices[0]!.files).toEqual(['src/helper.ts']);
    expect(plan.slices[1]!.files).toEqual(['src/engine.ts']);
    expect(plan.slices[1]!.depends_on_slices).toEqual([plan.slices[0]!.id]);

    // 2. Positive control: if helper.ts actually accesses NEW member e.b(), it keeps a hard edge. The cycle
    //    (engine.ts imports the new helper.ts, helper.ts calls the new Engine.b) no longer fails the plan:
    //    engine.ts is split so the part adding b() lands no later than helper.ts, and helper.ts lands no later
    //    than the part of engine.ts that imports it.
    writeFileRel(
      repro.repo,
      'src/helper.ts',
      "import type { Engine } from './engine';\nexport function helper(e: Engine): void {\n  e.b();\n}\nexport const HELPER_V = 1;\n",
    );
    commitAll(repro.repo, 'helper now accesses new member e.b()');
    const expectCoordinatedEngineSplit = (res: ReturnType<typeof runPort>) => {
      expect(res.status).toBe(0);
      const out = JSON.parse(res.stdout).result as { oversized_sccs: unknown[]; slices: JointSliceView[] };
      expect(out.oversized_sccs).toEqual([]);
      for (const s of out.slices) expect(s.source_lines).toBeLessThanOrEqual(8);
      const memberAt = sliceAdding(out.slices, 'src/engine.ts', /b\(\): void/);
      const helperAt = sliceAdding(out.slices, 'src/helper.ts', /export function helper/);
      const importAt = sliceAdding(out.slices, 'src/engine.ts', /import \{ helper \}/);
      expect(memberAt).toBeGreaterThanOrEqual(0);
      expect(memberAt).toBeLessThanOrEqual(helperAt);
      expect(helperAt).toBeLessThanOrEqual(importAt);
      expect(memberAt).toBeLessThan(importAt);
    };
    expectCoordinatedEngineSplit(runPort(['plan', '--trust', 'worktree', '--cap', '8', '--json'], {
      cwd: repro.repo,
      stateRoot: repro.stateRoot,
    }));

    // Destructuring { b } = e also keeps a hard edge
    writeFileRel(
      repro.repo,
      'src/helper.ts',
      "import type { Engine } from './engine';\nexport function helper(e: Engine): void {\n  const { b } = e;\n  b();\n}\n",
    );
    commitAll(repro.repo, 'helper destructures new member b');
    expectCoordinatedEngineSplit(runPort(['plan', '--trust', 'worktree', '--cap', '8', '--json'], {
      cwd: repro.repo,
      stateRoot: repro.stateRoot,
    }));

    // Unrelated object other.b() does NOT trigger a false hard edge when e only calls e.a()
    writeFileRel(
      repro.repo,
      'src/helper.ts',
      "import type { Engine } from './engine';\nexport function helper(e: Engine, other: { b(): void }): void {\n  e.a();\n  other.b();\n}\n",
    );
    commitAll(repro.repo, 'helper only calls e.a() plus unrelated other.b()');
    const unrelatedOk = runPort(['plan', '--trust', 'worktree', '--cap', '8', '--json'], {
      cwd: repro.repo,
      stateRoot: repro.stateRoot,
    });
    expect(unrelatedOk.status).toBe(0);
    const unrelatedSlices = JSON.parse(unrelatedOk.stdout).result.slices as Array<{ files: string[] }>;
    expect(unrelatedSlices.length).toBe(2);
    expect(unrelatedSlices[0]!.files).toEqual(['src/helper.ts']);
    expect(unrelatedSlices[1]!.files).toEqual(['src/engine.ts']);

    // 3. Namespace controls: bare namespace import OR accessing only unchanged eng.VERSION does NOT add a hard edge;
    //    accessing newly added eng.run() DOES add a hard edge!
    const nsRepo = initBaseRepo();
    writeFileRel(
      nsRepo.repo,
      'src/engine.ts',
      'export interface Engine { a(): void; }\nexport const VERSION = 1;\nexport function calc(x: number): number { return x; }\n',
    );
    commitAll(nsRepo.repo, 'base ns engine');
    git(nsRepo.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(
      nsRepo.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
      }),
    );
    writeFileRel(
      nsRepo.repo,
      'src/ns-unchanged.ts',
      "import * as eng from './engine';\nexport function ver(): number {\n  return eng.VERSION;\n}\nexport const TAG = 1;\n",
    );
    writeFileRel(
      nsRepo.repo,
      'src/ns-bare.ts',
      "import * as eng from './engine';\nexport function noop(): number {\n  void eng;\n  return 1;\n}\n",
    );
    writeFileRel(
      nsRepo.repo,
      'src/ns-added.ts',
      "import * as eng from './engine';\nexport function go(e: eng.Engine): void {\n  eng.run(e);\n}\nexport const GO = 1;\n",
    );
    writeFileRel(
      nsRepo.repo,
      'src/engine.ts',
      "import { ver } from './ns-unchanged';\nimport { noop } from './ns-bare';\nexport interface Engine { a(): void; b(): void; }\nexport const VERSION = 1;\nexport function calc(x: number): number { return x + ver() + noop(); }\nexport function run(e: Engine): void { e.b(); }\n",
    );
    commitAll(nsRepo.repo, 'trunk namespace controls');

    const nsPlan = runPort(['plan', '--trust', 'worktree', '--cap', '8', '--json'], {
      cwd: nsRepo.repo,
      stateRoot: nsRepo.stateRoot,
    });
    expect(nsPlan.status).toBe(0);
    const nsSlices = JSON.parse(nsPlan.stdout).result.slices as Array<{ id: string; files: string[]; depends_on_slices: string[] }>;
    const idxOf = (f: string) => nsSlices.findIndex((s) => s.files.includes(f));
    expect(idxOf('src/ns-unchanged.ts')).toBeLessThan(idxOf('src/engine.ts'));
    expect(idxOf('src/ns-bare.ts')).toBeLessThan(idxOf('src/engine.ts'));
    expect(idxOf('src/ns-added.ts')).toBeGreaterThan(idxOf('src/engine.ts'));
    expect(nsSlices[idxOf('src/ns-added.ts')]!.depends_on_slices).toContain(nsSlices[idxOf('src/engine.ts')]!.id);

    // 4. Non-cyclic soft edge is preserved outside oversized cycles, and breaking function arity stays hard
    const fnRepo = initBaseRepo();
    writeFileRel(
      fnRepo.repo,
      'src/z-lib.ts',
      'export function compute(x: number): number { return x + 1; }\nexport function strictArity(a: number): number { return a; }\n',
    );
    commitAll(fnRepo.repo, 'base fn repo');
    git(fnRepo.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(
      fnRepo.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
      }),
    );
    writeFileRel(
      fnRepo.repo,
      'src/z-lib.ts',
      'export function compute(x: number): number {\n  const y = x * 2;\n  return y + 1;\n}\nexport function strictArity(a: number): number { return a; }\n',
    );
    writeFileRel(
      fnRepo.repo,
      'src/a-caller.ts',
      "import { compute } from './z-lib';\nexport function runCaller(n: number): number {\n  return compute(n);\n}\nexport const C = 1;\n",
    );
    commitAll(fnRepo.repo, 'body-only modified function with non-cyclic caller');
    const softOrder = runPort(['plan', '--trust', 'worktree', '--cap', '6', '--json'], {
      cwd: fnRepo.repo,
      stateRoot: fnRepo.stateRoot,
    });
    expect(softOrder.status).toBe(0);
    const softSlices = JSON.parse(softOrder.stdout).result.slices as Array<{ id: string; files: string[]; depends_on_slices: string[] }>;
    // Even though a-caller < z-lib alphabetically, non-cyclic soft edge orders z-lib BEFORE a-caller!
    const zIdx = softSlices.findIndex((s) => s.files.includes('src/z-lib.ts'));
    const aIdx = softSlices.findIndex((s) => s.files.includes('src/a-caller.ts'));
    expect(zIdx).toBeLessThan(aIdx);
    expect(softSlices[aIdx]!.depends_on_slices).toContain(softSlices[zIdx]!.id);

    // Breaking required arity creates a hard edge (so mutual import with caller produces oversized SCC)
    writeFileRel(
      fnRepo.repo,
      'src/z-lib.ts',
      "import { runCaller } from './a-caller';\nexport function compute(x: number): number { return runCaller(x); }\nexport function strictArity(a: number, b: string): number { return a + b.length; }\n",
    );
    writeFileRel(
      fnRepo.repo,
      'src/a-caller.ts',
      "import { strictArity } from './z-lib';\nexport function runCaller(n: number): number {\n  return strictArity(n, 'ok');\n}\nexport const C = 1;\n",
    );
    commitAll(fnRepo.repo, 'breaking required arity mutual cycle');
    const arityCycle = runPort(['plan', '--trust', 'worktree', '--cap', '6', '--json'], {
      cwd: fnRepo.repo,
      stateRoot: fnRepo.stateRoot,
    });
    expect(arityCycle.status).toBe(1);
    expect(JSON.parse(arityCycle.stdout).error.code).toBe('PORT_SLICE_SCC_OVERSIZED');
  }, 45_000);

  test('companion polish: oversized blob warning in plan, status plan_error without partial ratio, and --detect excluding scripts/**', () => {
    // 1. Oversized blob (> 4 MiB) skipped by name-deps records a visible warning in plan output
    const bigBlob = initBaseRepo();
    writeFileRel(
      bigBlob.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
        limits: { cap_source_lines: 100 },
      }),
    );
    commitAll(bigBlob.repo, 'base big blob');
    git(bigBlob.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(bigBlob.repo, 'src/huge.ts', 'export const PAYLOAD = "' + 'x'.repeat(4150 * 1024) + '";\n');
    writeFileRel(bigBlob.repo, 'src/small.ts', 'export const SMALL = 1;\n');
    commitAll(bigBlob.repo, 'add >4 MiB ts file and small file');

    const bigPlanJson = runPort(['plan', '--json'], { cwd: bigBlob.repo, stateRoot: bigBlob.stateRoot });
    expect(bigPlanJson.status).toBe(0);
    const bigEnv = JSON.parse(bigPlanJson.stdout) as { warnings?: string[]; result: { warnings?: string[] } };
    expect(bigEnv.warnings?.some((w) => w.includes('src/huge.ts') && w.includes('4096 KiB'))).toBe(true);
    expect(bigEnv.result.warnings?.some((w) => w.includes('src/huge.ts') && w.includes('4096 KiB'))).toBe(true);
    expect(bigPlanJson.stderr).toContain('src/huge.ts');

    const bigPlanText = runPort(['plan'], { cwd: bigBlob.repo, stateRoot: bigBlob.stateRoot });
    expect(bigPlanText.status).toBe(0);
    expect(bigPlanText.stdout).toContain('Warnings:');
    expect(bigPlanText.stdout).toContain('src/huge.ts');

    // 2. status when planning fails (oversized hard SCC) reports slices_planned=null, slices_landed=null,
    //    plan_error + clean warning, and text omits any stale 0/N ratio
    const badStatus = initBaseRepo();
    writeFileRel(
      badStatus.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['crates/**'] },
        limits: { cap_source_lines: 30 },
        member_map: [
          { id: 'alpha', paths: ['crates/alpha/**'], depends_on: ['beta'] },
          { id: 'beta', paths: ['crates/beta/**'], depends_on: ['alpha'] },
        ],
      }),
    );
    commitAll(badStatus.repo, 'base hard cycle');
    git(badStatus.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(badStatus.repo, 'crates/alpha/a.rs', linesOf('a', 20));
    writeFileRel(badStatus.repo, 'crates/beta/b.rs', linesOf('b', 20));
    commitAll(badStatus.repo, 'oversized cycle trunk');

    const stFailJson = runPort(['status', '--json'], { cwd: badStatus.repo, stateRoot: badStatus.stateRoot });
    expect(stFailJson.status).toBe(0);
    const stRes = JSON.parse(stFailJson.stdout).result as {
      slices_planned: number | null;
      slices_landed: number | null;
      unlanded_slices: number;
      slice_progress: unknown[];
      plan_error?: string;
      warnings: string[];
      overall_status: string;
    };
    expect(stRes.slices_planned).toBeNull();
    expect(stRes.slices_landed).toBeNull();
    expect(stRes.slice_progress).toEqual([]);
    expect(stRes.unlanded_slices).toBe(2);
    expect(stRes.plan_error).toContain('dependency cycle(s) exceed 30 source lines');
    expect(stRes.warnings.some((w) => w.includes('slice planning failed'))).toBe(true);
    expect(stRes.overall_status).toBe('warn');

    const stFailText = runPort(['status'], { cwd: badStatus.repo, stateRoot: badStatus.stateRoot });
    expect(stFailText.status).toBe(0);
    expect(stFailText.stdout).toContain('Slices: plan=failed (estimated_unlanded=2)');
    expect(stFailText.stdout).not.toContain('landed=0/');

    // 3. init-config --detect excludes scripts/** when primary code dirs exist, and keeps scripts/** when sole dir
    const detMixed = initBaseRepo();
    git(detMixed.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(detMixed.repo, 'src/core.ts', linesOf('core', 300));
    writeFileRel(detMixed.repo, 'rust/src/lib.rs', linesOf('rs', 150));
    writeFileRel(detMixed.repo, 'scripts/helper.ts', linesOf('helper', 500));
    commitAll(detMixed.repo, 'add src, rust, and scripts');
    const detMixedRes = runPort(['init-config', '--detect', '--base', 'main', '--trunk', 'port/main', '--json'], {
      cwd: detMixed.repo,
      stateRoot: detMixed.stateRoot,
    });
    expect(detMixedRes.status).toBe(0);
    const mixedPaths = JSON.parse(detMixedRes.stdout).result.config.paths.port_paths as string[];
    expect(mixedPaths).toContain('src/**');
    expect(mixedPaths).toContain('rust/**');
    expect(mixedPaths).not.toContain('scripts/**');

    const detScriptsOnly = initBaseRepo();
    git(detScriptsOnly.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(detScriptsOnly.repo, 'scripts/only.ts', linesOf('only', 120));
    commitAll(detScriptsOnly.repo, 'add scripts only');
    const detOnlyRes = runPort(['init-config', '--detect', '--base', 'main', '--trunk', 'port/main', '--json'], {
      cwd: detScriptsOnly.repo,
      stateRoot: detScriptsOnly.stateRoot,
    });
    expect(detOnlyRes.status).toBe(0);
    expect(JSON.parse(detOnlyRes.stdout).result.config.paths.port_paths).toEqual(['scripts/**']);
  }, 45_000);
  test('oversized SCC folder splitting breaks false directory cycles while keeping non-oversized folders grouped', () => {
    // 1. Exact 4-file repro: dir:src/core/a and dir:src/core/b form a fake 2-folder cycle (12 lines > cap 8)
    //    even though the file graph is acyclic (w.ts, y.ts -> x.ts, z.ts).
    const repo = initBaseRepo();
    writeFileRel(repo.repo, 'src/core/base.ts', 'export const BASE = 1;\n');
    commitAll(repo.repo, 'base core file');
    git(repo.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(
      repo.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
      }),
    );
    writeFileRel(repo.repo, 'src/core/a/w.ts', 'export function w(): number {\n  return 1;\n}\n');
    writeFileRel(
      repo.repo,
      'src/core/a/x.ts',
      "import { y } from '../b/y';\nexport const x = y() + 1;\nexport const xTag = x;\n",
    );
    writeFileRel(repo.repo, 'src/core/b/y.ts', 'export function y(): number {\n  return 2;\n}\n');
    writeFileRel(
      repo.repo,
      'src/core/b/z.ts',
      "import { w } from '../a/w';\nexport const z = w() + 2;\nexport const zTag = z;\n",
    );
    commitAll(repo.repo, 'trunk adds cross-folder acyclic providers and consumers');

    const planText = runPort(['plan', '--trust', 'worktree', '--cap', '8'], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
    });
    expect(planText.status).toBe(0);
    expect(planText.stdout).toContain('PORT: cmd=plan status=ok');
    expect(planText.stderr).not.toContain('PORT_SLICE_SCC_OVERSIZED');

    const planJson = runPort(['plan', '--trust', 'worktree', '--cap', '8', '--json'], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
    });
    expect(planJson.status).toBe(0);
    const plan = JSON.parse(planJson.stdout).result as {
      dep_order: string;
      oversized_sccs: unknown[];
      slices: Array<{ id: string; members: string[]; files: string[]; depends_on_slices: string[] }>;
    };
    expect(plan.dep_order).toBe('static');
    expect(plan.oversized_sccs).toEqual([]);
    const idxOf = (f: string) => plan.slices.findIndex((s) => s.files.includes(f));
    expect(idxOf('src/core/a/w.ts')).toBeGreaterThanOrEqual(0);
    expect(idxOf('src/core/b/y.ts')).toBeGreaterThanOrEqual(0);
    expect(idxOf('src/core/a/w.ts')).toBeLessThan(idxOf('src/core/b/z.ts'));
    expect(idxOf('src/core/b/y.ts')).toBeLessThan(idxOf('src/core/a/x.ts'));
    expect(idxOf('src/core/a/w.ts')).toBeLessThan(idxOf('src/core/a/x.ts'));
    expect(idxOf('src/core/b/y.ts')).toBeLessThan(idxOf('src/core/b/z.ts'));

    // 2. Non-oversized sibling directory stays grouped as dir:src/util, intra-dir edge x->w is preserved, and status succeeds
    writeFileRel(repo.repo, 'src/util/u1.ts', 'export const U1 = 1;\n');
    writeFileRel(repo.repo, 'src/util/u2.ts', 'export const U2 = 2;\n');
    writeFileRel(
      repo.repo,
      'src/core/a/x.ts',
      "import { y } from '../b/y';\nimport { w } from './w';\nexport const x = y() + w();\n",
    );
    commitAll(repo.repo, 'add sibling util folder and intra-dir import');

    const planWithUtil = runPort(['plan', '--trust', 'worktree', '--cap', '8', '--json'], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
    });
    expect(planWithUtil.status).toBe(0);
    const utilRes = JSON.parse(planWithUtil.stdout).result as {
      oversized_sccs: unknown[];
      slices: Array<{ members: string[]; files: string[] }>;
    };
    expect(utilRes.oversized_sccs).toEqual([]);
    expect(utilRes.slices.some((s) => s.members.includes('dir:src/util'))).toBe(true);
    const idx2 = (f: string) => utilRes.slices.findIndex((s) => s.files.includes(f));
    expect(idx2('src/core/a/w.ts')).toBeLessThan(idx2('src/core/a/x.ts'));
    expect(idx2('src/core/b/y.ts')).toBeLessThan(idx2('src/core/a/x.ts'));

    const stJson = runPort(['status', '--trust', 'worktree', '--json'], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
    });
    expect(stJson.status).toBe(0);
    const st = JSON.parse(stJson.stdout).result as { slices_planned: number | null; plan_error?: string };
    expect(st.plan_error).toBeUndefined();
    expect(st.slices_planned).toBeGreaterThan(0);
  }, 45_000);

  test('required-member heritage coupling across unchanged bridges, positive/optional controls, >600 KiB blobs, and Rust traits', () => {
    // 1. Exact 3-file repro: src/members.ts gains required b(): void, src/engine.ts is UNCHANGED, src/zimpl.ts implements Engine
    const repo = initBaseRepo();
    writeFileRel(repo.repo, 'src/members.ts', 'export interface M {\n  a(): void;\n}\n');
    writeFileRel(
      repo.repo,
      'src/engine.ts',
      "import type { M } from './members';\nexport interface Engine extends M {}\n",
    );
    writeFileRel(
      repo.repo,
      'src/zimpl.ts',
      "import type { Engine } from './engine';\nexport class Impl implements Engine {\n  a(): void {}\n}\n",
    );
    commitAll(repo.repo, 'base interface, unchanged bridge, and impl');
    git(repo.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(
      repo.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
      }),
    );
    writeFileRel(repo.repo, 'src/members.ts', 'export interface M {\n  a(): void;\n  b(): void;\n}\n');
    writeFileRel(
      repo.repo,
      'src/zimpl.ts',
      "import type { Engine } from './engine';\nexport class Impl implements Engine {\n  a(): void {}\n  b(): void {}\n}\n",
    );
    commitAll(repo.repo, 'trunk adds required member b() to M and Impl');

    const reqPlan = runPort(['plan', '--trust', 'worktree', '--cap', '1', '--json'], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
    });
    expect(reqPlan.status).toBe(0);
    const reqRes = JSON.parse(reqPlan.stdout).result as {
      dep_order: string;
      oversized_sccs: unknown[];
      warnings?: string[];
      slices: Array<{ id: string; files: string[]; depends_on_slices: string[] }>;
    };
    expect(reqRes.dep_order).toBe('static');
    expect(reqRes.oversized_sccs).toEqual([]);
    const zIdx = reqRes.slices.findIndex((s) => s.files.includes('src/zimpl.ts'));
    const mIdx = reqRes.slices.findIndex((s) => s.files.includes('src/members.ts'));
    expect(zIdx).toBeGreaterThanOrEqual(0);
    expect(mIdx).toBeGreaterThanOrEqual(0);
    expect(zIdx).toBeLessThanOrEqual(mIdx);
    expect(zIdx).toBe(0);
    expect(mIdx).toBe(1);
    expect(reqRes.slices[mIdx]!.depends_on_slices).toContain(reqRes.slices[zIdx]!.id);

    // 2. Positive control: zimpl.ts ALSO imports a newly added exported type from members.ts -> both land in the same slice
    writeFileRel(
      repo.repo,
      'src/members.ts',
      'export interface BSpec {\n  ok: boolean;\n}\nexport interface M {\n  a(): void;\n  b(spec: BSpec): void;\n}\n',
    );
    writeFileRel(
      repo.repo,
      'src/zimpl.ts',
      "import type { Engine } from './engine';\nimport type { BSpec } from './members';\nexport class Impl implements Engine {\n  a(): void {}\n  b(spec: BSpec): void { void spec; }\n}\n",
    );
    writeFileRel(repo.repo, 'src/other.ts', 'export const O1 = 1;\nexport const O2 = 2;\nexport const O3 = 3;\n');
    commitAll(repo.repo, 'positive control: zimpl uses new BSpec type from members');

    // Total 9 lines > cap 6 subdivides dir:src into 3 file units; mutual hard edges couple members.ts + zimpl.ts (6 lines) into one slice
    const togetherPlan = runPort(['plan', '--trust', 'worktree', '--cap', '6', '--json'], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
    });
    expect(togetherPlan.status).toBe(0);
    const togetherRes = JSON.parse(togetherPlan.stdout).result as {
      dep_order: string;
      slices: Array<{ files: string[] }>;
    };
    expect(togetherRes.dep_order).toBe('static');
    expect(togetherRes.slices.length).toBe(2);
    const sameSlice = togetherRes.slices.find(
      (s) => s.files.includes('src/members.ts') && s.files.includes('src/zimpl.ts'),
    );
    expect(sameSlice).toBeDefined();

    // And at cap 4 (< combined 6 lines), the mutual hard cycle is peeled member by member instead of failing:
    // the new BSpec type lands first, the implementation of b() lands no later than the required member M.b.
    const tightTogether = runPort(['plan', '--trust', 'worktree', '--cap', '4', '--json'], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
    });
    expect(tightTogether.status).toBe(0);
    const tightRes = JSON.parse(tightTogether.stdout).result as { oversized_sccs: unknown[]; slices: JointSliceView[] };
    expect(tightRes.oversized_sccs).toEqual([]);
    for (const s of tightRes.slices) expect(s.source_lines).toBeLessThanOrEqual(4);
    const specAt = sliceAdding(tightRes.slices, 'src/members.ts', /export interface BSpec/);
    const implAt = sliceAdding(tightRes.slices, 'src/zimpl.ts', /b\(spec: BSpec\): void \{/);
    const requiredAt = sliceAdding(tightRes.slices, 'src/members.ts', /b\(spec: BSpec\): void;/);
    expect(specAt).toBeGreaterThanOrEqual(0);
    expect(specAt).toBeLessThanOrEqual(implAt);
    expect(implAt).toBeLessThanOrEqual(requiredAt);
    expect(specAt).toBeLessThan(requiredAt);

    // 3. Optional-member negative control: b?(): void does NOT force members.ts -> zimpl.ts
    fs.rmSync(path.join(repo.repo, 'src/other.ts'));
    writeFileRel(repo.repo, 'src/members.ts', 'export interface M {\n  a(): void;\n  b?(): void;\n}\n');
    writeFileRel(
      repo.repo,
      'src/zimpl.ts',
      "import type { Engine } from './engine';\nexport class Impl implements Engine {\n  a(): void {}\n  b(): void {}\n}\n",
    );
    commitAll(repo.repo, 'optional member negative control');

    const optPlan = runPort(['plan', '--trust', 'worktree', '--cap', '1', '--json'], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
    });
    expect(optPlan.status).toBe(0);
    const optRes = JSON.parse(optPlan.stdout).result as {
      dep_order: string;
      slices: Array<{ files: string[]; depends_on_slices: string[] }>;
    };
    expect(optRes.dep_order).toBe('none');
    expect(optRes.slices[0]!.files).toEqual(['src/members.ts']);
    expect(optRes.slices[1]!.files).toEqual(['src/zimpl.ts']);
    expect(optRes.slices[1]!.depends_on_slices).toEqual([]);

    // 4. Large-blob control: >600 KiB TypeScript file containing implements Engine is NOT skipped (zero skip warning!)
    const bigRepo = initBaseRepo();
    const bigPad = 'export const PAD = "' + 'p'.repeat(650 * 1024) + '";\n';
    writeFileRel(bigRepo.repo, 'src/members.ts', 'export interface M {\n  a(): void;\n}\n');
    writeFileRel(
      bigRepo.repo,
      'src/engine.ts',
      "import type { M } from './members';\nexport interface Engine extends M {}\n",
    );
    writeFileRel(
      bigRepo.repo,
      'src/zimpl.ts',
      bigPad + "import type { Engine } from './engine';\nexport class Impl implements Engine {\n  a(): void {}\n}\n",
    );
    commitAll(bigRepo.repo, 'base >600 KiB impl');
    git(bigRepo.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(
      bigRepo.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
      }),
    );
    writeFileRel(bigRepo.repo, 'src/members.ts', 'export interface M {\n  a(): void;\n  b(): void;\n}\n');
    writeFileRel(
      bigRepo.repo,
      'src/zimpl.ts',
      bigPad +
        "import type { Engine } from './engine';\nexport class Impl implements Engine {\n  a(): void {}\n  b(): void {}\n}\n",
    );
    commitAll(bigRepo.repo, 'trunk adds required b() with >600 KiB impl');

    const bigImplPlan = runPort(['plan', '--trust', 'worktree', '--cap', '1', '--json'], {
      cwd: bigRepo.repo,
      stateRoot: bigRepo.stateRoot,
    });
    expect(bigImplPlan.status).toBe(0);
    const bigImplEnv = JSON.parse(bigImplPlan.stdout) as {
      warnings?: string[];
      result: {
        dep_order: string;
        warnings?: string[];
        slices: Array<{ files: string[]; depends_on_slices: string[] }>;
      };
    };
    expect(bigImplEnv.warnings ?? []).toEqual([]);
    expect(bigImplEnv.result.warnings ?? []).toEqual([]);
    expect(bigImplEnv.result.dep_order).toBe('static');
    expect(bigImplEnv.result.slices[0]!.files).toEqual(['src/zimpl.ts']);
    expect(bigImplEnv.result.slices[1]!.files).toEqual(['src/members.ts']);

    // 5. Barrel re-export + Rust required vs defaulted trait method controls
    const barrelRepo = initBaseRepo();
    writeFileRel(barrelRepo.repo, 'src/members.ts', 'export interface M {\n  a(): void;\n}\n');
    writeFileRel(barrelRepo.repo, 'src/index.ts', "export * from './members';\n");
    writeFileRel(
      barrelRepo.repo,
      'src/engine.ts',
      "import type { M } from './index';\nexport interface Engine extends M {}\n",
    );
    writeFileRel(
      barrelRepo.repo,
      'src/zimpl.ts',
      "import type { Engine } from './engine';\nexport class Impl implements Engine {\n  a(): void {}\n}\n",
    );
    commitAll(barrelRepo.repo, 'base barrel re-export');
    git(barrelRepo.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(
      barrelRepo.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
      }),
    );
    writeFileRel(barrelRepo.repo, 'src/members.ts', 'export interface M {\n  a(): void;\n  b(): void;\n}\n');
    writeFileRel(
      barrelRepo.repo,
      'src/zimpl.ts',
      "import type { Engine } from './engine';\nexport class Impl implements Engine {\n  a(): void {}\n  b(): void {}\n}\n",
    );
    commitAll(barrelRepo.repo, 'trunk adds required b() through unchanged barrel + bridge');

    const barrelPlan = runPort(['plan', '--trust', 'worktree', '--cap', '1', '--json'], {
      cwd: barrelRepo.repo,
      stateRoot: barrelRepo.stateRoot,
    });
    expect(barrelPlan.status).toBe(0);
    const barrelRes = JSON.parse(barrelPlan.stdout).result as {
      dep_order: string;
      slices: Array<{ files: string[] }>;
    };
    expect(barrelRes.dep_order).toBe('static');
    expect(barrelRes.slices[0]!.files).toEqual(['src/zimpl.ts']);
    expect(barrelRes.slices[1]!.files).toEqual(['src/members.ts']);

    const rustRepo = initBaseRepo();
    writeFileRel(rustRepo.repo, 'src/lib.rs', 'pub mod traits;\npub mod zimpl;\n');
    writeFileRel(rustRepo.repo, 'src/traits.rs', 'pub trait Engine {\n  fn a(&self);\n}\n');
    writeFileRel(
      rustRepo.repo,
      'src/zimpl.rs',
      'use crate::traits::Engine;\npub struct Impl;\nimpl Engine for Impl {\n  fn a(&self) {}\n}\n',
    );
    commitAll(rustRepo.repo, 'base rust trait');
    git(rustRepo.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(
      rustRepo.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
      }),
    );
    writeFileRel(rustRepo.repo, 'src/traits.rs', 'pub trait Engine {\n  fn a(&self);\n  fn b(&self);\n}\n');
    writeFileRel(
      rustRepo.repo,
      'src/zimpl.rs',
      'use crate::traits::Engine;\npub struct Impl;\nimpl Engine for Impl {\n  fn a(&self) {}\n  fn b(&self) {}\n}\n',
    );
    commitAll(rustRepo.repo, 'trunk adds required rust trait method');

    const rustReq = runPort(['plan', '--trust', 'worktree', '--cap', '1', '--json'], {
      cwd: rustRepo.repo,
      stateRoot: rustRepo.stateRoot,
    });
    expect(rustReq.status).toBe(0);
    const rustReqRes = JSON.parse(rustReq.stdout).result as {
      dep_order: string;
      slices: Array<{ files: string[] }>;
    };
    expect(rustReqRes.dep_order).toBe('static');
    expect(rustReqRes.slices[0]!.files).toEqual(['src/zimpl.rs']);
    expect(rustReqRes.slices[1]!.files).toEqual(['src/traits.rs']);

    // Defaulted Rust trait method does NOT force traits.rs -> zimpl.rs
    writeFileRel(
      rustRepo.repo,
      'src/traits.rs',
      'pub trait Engine {\n  fn a(&self);\n  fn opt(&self) {}\n}\n',
    );
    writeFileRel(
      rustRepo.repo,
      'src/zimpl.rs',
      'use crate::traits::Engine;\npub struct Impl;\nimpl Engine for Impl {\n  fn a(&self) {}\n  fn opt(&self) {}\n}\n',
    );
    commitAll(rustRepo.repo, 'trunk adds defaulted rust trait method');

    const rustOpt = runPort(['plan', '--trust', 'worktree', '--cap', '1', '--json'], {
      cwd: rustRepo.repo,
      stateRoot: rustRepo.stateRoot,
    });
    expect(rustOpt.status).toBe(0);
    const rustOptRes = JSON.parse(rustOpt.stdout).result as {
      slices: Array<{ files: string[] }>;
    };
    expect(rustOptRes.slices[0]!.files).toEqual(['src/traits.rs']);
    expect(rustOptRes.slices[1]!.files).toEqual(['src/zimpl.rs']);

    // 6. Abstract class gaining required abstract member through unchanged abstract bridge + single-line assignment-heavy consumer
    const absRepo = initBaseRepo();
    writeFileRel(absRepo.repo, 'src/base.ts', 'export abstract class Base {\n  abstract a(): void;\n}\n');
    writeFileRel(
      absRepo.repo,
      'src/mid.ts',
      "import { Base } from './base';\nexport abstract class Mid extends Base {}\n",
    );
    writeFileRel(
      absRepo.repo,
      'src/zsub.ts',
      "import { Mid } from './mid';\nexport class Sub extends Mid {\n  a(): void {}\n}\n",
    );
    commitAll(absRepo.repo, 'base abstract class');
    git(absRepo.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(
      absRepo.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
      }),
    );
    writeFileRel(
      absRepo.repo,
      'src/base.ts',
      'export abstract class Base {\n  abstract a(): void;\n  abstract b(): void;\n  abstract c(): void;\n}\n',
    );
    const longAssignLine = Array.from({ length: 2000 }, (_, i) => `v${i}=1`).join(',');
    writeFileRel(
      absRepo.repo,
      'src/zsub.ts',
      `import { Mid } from './mid';\nexport class Sub extends Mid {\n  a(): void {}\n  b(): void {}\n  c(): void {}\n}\n`,
    );
    writeFileRel(
      absRepo.repo,
      'src/min.ts',
      `import type { Base } from './base';\nexport function touch(raw: unknown): void { const ${longAssignLine}; const inst = raw as Base; inst.b(); void v0; }\n`,
    );
    commitAll(absRepo.repo, 'trunk adds abstract b() and assignment-heavy consumer');

    const absPlan = runPort(['plan', '--trust', 'worktree', '--cap', '2', '--json'], {
      cwd: absRepo.repo,
      stateRoot: absRepo.stateRoot,
    });
    expect(absPlan.status).toBe(0);
    const absRes = JSON.parse(absPlan.stdout).result as {
      dep_order: string;
      slices: Array<{ files: string[] }>;
    };
    expect(absRes.dep_order).toBe('static');
    const subIdx = absRes.slices.findIndex((s) => s.files.includes('src/zsub.ts'));
    const baseIdx = absRes.slices.findIndex((s) => s.files.includes('src/base.ts'));
    const minIdx = absRes.slices.findIndex((s) => s.files.includes('src/min.ts'));
    expect(subIdx).toBeLessThan(baseIdx);
    expect(baseIdx).toBeLessThan(minIdx);
  }, 45_000);

  test('inherited interface members propagate down extends chains to callers across unchanged bridges', () => {
    // 1. Exact 3-file repro: zext.ts adds b(), engine.ts (unchanged) extends Ext, auser.ts calls e.b()
    const repo = initBaseRepo();
    writeFileRel(repo.repo, 'src/zext.ts', 'export interface Ext {\n  c(): void;\n}\n');
    writeFileRel(
      repo.repo,
      'src/engine.ts',
      "import type { Ext } from './zext';\nexport interface Engine extends Ext {\n  a(): void;\n}\n",
    );
    writeFileRel(
      repo.repo,
      'src/auser.ts',
      "import type { Engine } from './engine';\nexport function u(e: Engine): void {\n  e.a();\n}\n",
    );
    commitAll(repo.repo, 'base inherited interface chain');
    git(repo.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(
      repo.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
      }),
    );
    writeFileRel(repo.repo, 'src/zext.ts', 'export interface Ext {\n  c(): void;\n  b(): void;\n}\n');
    writeFileRel(
      repo.repo,
      'src/auser.ts',
      "import type { Engine } from './engine';\nexport function u(e: Engine): void {\n  e.a();\n  e.b();\n}\n",
    );
    commitAll(repo.repo, 'trunk adds b() to Ext and calls e.b() via Engine');

    const planText = runPort(['plan', '--trust', 'worktree', '--cap', '1'], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
    });
    expect(planText.status).toBe(0);
    expect(planText.stdout).toContain('PORT: cmd=plan status=ok');

    const planJson = runPort(['plan', '--trust', 'worktree', '--cap', '1', '--json'], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
    });
    expect(planJson.status).toBe(0);
    const res = JSON.parse(planJson.stdout).result as {
      dep_order: string;
      oversized_sccs: unknown[];
      slices: Array<{ id: string; files: string[]; depends_on_slices: string[] }>;
    };
    expect(res.dep_order).toBe('static');
    expect(res.oversized_sccs).toEqual([]);
    const zextIdx = res.slices.findIndex((s) => s.files.includes('src/zext.ts'));
    const auserIdx = res.slices.findIndex((s) => s.files.includes('src/auser.ts'));
    expect(zextIdx).toBe(0);
    expect(auserIdx).toBe(1);
    expect(res.slices[auserIdx]!.depends_on_slices).toContain(res.slices[zextIdx]!.id);

    // 2. Negative control: if auser.ts does NOT call e.b(), no hard edge to zext.ts is emitted
    writeFileRel(
      repo.repo,
      'src/auser.ts',
      "import type { Engine } from './engine';\nexport function u(e: Engine): void {\n  e.a();\n  e.c();\n}\n",
    );
    commitAll(repo.repo, 'negative control: auser only uses existing members');
    const negJson = runPort(['plan', '--trust', 'worktree', '--cap', '1', '--json'], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
    });
    expect(negJson.status).toBe(0);
    const negRes = JSON.parse(negJson.stdout).result as {
      dep_order: string;
      slices: Array<{ files: string[] }>;
    };
    expect(negRes.dep_order).toBe('none');
    expect(negRes.slices[0]!.files).toEqual(['src/auser.ts']);
    expect(negRes.slices[1]!.files).toEqual(['src/zext.ts']);
  }, 30_000);

  test('exported object literal gaining keys couples spreaders moving keys out and orders key consumers', () => {
    // 1. Exact 2-file repro: members.ts adds k1 to OBJ while consumer.ts spreads ...OBJ and moves k1 out of base
    const repo = initBaseRepo();
    writeFileRel(repo.repo, 'src/members.ts', 'export const OBJ = {\n  a: 1,\n};\n');
    writeFileRel(
      repo.repo,
      'src/consumer.ts',
      "import { OBJ } from './members';\nexport const combined = {\n  ...OBJ,\n  k1: 2,\n};\n",
    );
    writeFileRel(repo.repo, 'src/other.ts', 'export const OTHER = 1;\n');
    commitAll(repo.repo, 'base object literal and spreader');
    git(repo.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(
      repo.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
      }),
    );
    writeFileRel(repo.repo, 'src/members.ts', 'export const OBJ = {\n  a: 1,\n  k1: 2,\n};\n');
    writeFileRel(
      repo.repo,
      'src/consumer.ts',
      "import { OBJ } from './members';\nexport const combined = {\n  ...OBJ,\n};\n",
    );
    writeFileRel(repo.repo, 'src/other.ts', 'export const OTHER = 1;\nexport const EXTRA = 2;\nexport const EXTRA2 = 3;\n');
    commitAll(repo.repo, 'trunk moves k1 from consumer into OBJ');

    const sameSlicePlan = runPort(['plan', '--trust', 'worktree', '--cap', '2', '--json'], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
    });
    expect(sameSlicePlan.status).toBe(0);
    const sameRes = JSON.parse(sameSlicePlan.stdout).result as {
      dep_order: string;
      slices: Array<{ files: string[] }>;
    };
    expect(sameRes.dep_order).toBe('static');
    const paired = sameRes.slices.find(
      (s) => s.files.includes('src/members.ts') && s.files.includes('src/consumer.ts'),
    );
    expect(paired).toBeDefined();

    // Tight cap prevents members.ts landing alone before consumer.ts (surfaces mutual hard SCC)
    const tightPlan = runPort(['plan', '--trust', 'worktree', '--cap', '1', '--json'], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
    });
    expect(tightPlan.status).toBe(1);
    expect(JSON.parse(tightPlan.stdout).error.code).toBe('PORT_SLICE_SCC_OVERSIZED');

    // 2. Otherwise: spreader accessing newly added key orders members.ts BEFORE consumer.ts
    const accRepo = initBaseRepo();
    writeFileRel(accRepo.repo, 'src/zmembers.ts', 'export const OBJ = {\n  a: 1,\n};\n');
    writeFileRel(
      accRepo.repo,
      'src/aconsumer.ts',
      "import { OBJ } from './zmembers';\nexport const merged = { ...OBJ };\nexport function readA(): number {\n  return merged.a;\n}\n",
    );
    commitAll(accRepo.repo, 'base spreader reader');
    git(accRepo.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(
      accRepo.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
      }),
    );
    writeFileRel(accRepo.repo, 'src/zmembers.ts', 'export const OBJ = {\n  a: 1,\n  k1: 2,\n};\n');
    writeFileRel(
      accRepo.repo,
      'src/aconsumer.ts',
      "import { OBJ } from './zmembers';\nexport const merged = { ...OBJ };\nexport function readA(): number {\n  return merged.a + merged.k1;\n}\n",
    );
    commitAll(accRepo.repo, 'trunk spreads OBJ and reads newly added k1');

    const accPlan = runPort(['plan', '--trust', 'worktree', '--cap', '2', '--json'], {
      cwd: accRepo.repo,
      stateRoot: accRepo.stateRoot,
    });
    expect(accPlan.status).toBe(0);
    const accRes = JSON.parse(accPlan.stdout).result as {
      dep_order: string;
      slices: Array<{ id: string; files: string[]; depends_on_slices: string[] }>;
    };
    expect(accRes.dep_order).toBe('static');
    const zmIdx = accRes.slices.findIndex((s) => s.files.includes('src/zmembers.ts'));
    const acIdx = accRes.slices.findIndex((s) => s.files.includes('src/aconsumer.ts'));
    expect(zmIdx).toBe(0);
    expect(acIdx).toBe(1);
    expect(accRes.slices[acIdx]!.depends_on_slices).toContain(accRes.slices[zmIdx]!.id);
  }, 30_000);

  test('attached changed tests pull imported changed test helpers transitively into the earliest slice', () => {
    const repo = initBaseRepo();
    writeFileRel(repo.repo, 'src/a.ts', 'export function alpha(): number { return 1; }\n');
    writeFileRel(repo.repo, 'src/z.ts', 'export function zeta(): number { return 2; }\n');
    writeFileRel(repo.repo, 'test/helpers/chain.ts', 'export const BASE_ENV = {};\n');
    writeFileRel(
      repo.repo,
      'test/helpers/cli-spawn.ts',
      "import { BASE_ENV } from './chain';\nexport function baseEnv() { return BASE_ENV; }\n",
    );
    writeFileRel(
      repo.repo,
      'test/a.test.ts',
      "import { alpha } from '../src/a';\nimport { baseEnv } from './helpers/cli-spawn';\nvoid alpha;\nvoid baseEnv;\n",
    );
    commitAll(repo.repo, 'base sources and test helpers');
    git(repo.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(
      repo.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'], test_globs: ['test/**'] },
      }),
    );
    writeFileRel(repo.repo, 'src/a.ts', 'export function alpha(): number { return 10; }\n');
    writeFileRel(repo.repo, 'src/z.ts', 'export function zeta(): number { return 20; }\n');
    writeFileRel(repo.repo, 'test/helpers/chain.ts', 'export const BASE_ENV = {};\nexport const CLEAN_KEYS = ["DB_URL"];\n');
    writeFileRel(
      repo.repo,
      'test/helpers/cli-spawn.ts',
      "import { BASE_ENV, CLEAN_KEYS } from './chain';\nexport function baseEnv() { return BASE_ENV; }\nexport function envWithoutDatabaseUrl() { return CLEAN_KEYS; }\n",
    );
    writeFileRel(
      repo.repo,
      'test/a.test.ts',
      "import { alpha } from '../src/a';\nimport { envWithoutDatabaseUrl } from './helpers/cli-spawn';\nvoid alpha;\nvoid envWithoutDatabaseUrl;\n",
    );
    writeFileRel(repo.repo, 'test/unattached.test.ts', 'export const UNATTACHED = true;\n');
    commitAll(repo.repo, 'trunk updates a.test to import new helper from cli-spawn');

    const planJson = runPort(['plan', '--trust', 'worktree', '--cap', '2', '--json'], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
    });
    expect(planJson.status).toBe(0);
    const res = JSON.parse(planJson.stdout).result as {
      slices: Array<{ id: string; files: string[]; source_lines: number }>;
    };
    const aTestIdx = res.slices.findIndex((s) => s.files.includes('test/a.test.ts'));
    const spawnIdx = res.slices.findIndex((s) => s.files.includes('test/helpers/cli-spawn.ts'));
    const chainIdx = res.slices.findIndex((s) => s.files.includes('test/helpers/chain.ts'));
    const unattachedIdx = res.slices.findIndex((s) => s.files.includes('test/unattached.test.ts'));
    expect(aTestIdx).toBeGreaterThanOrEqual(0);
    expect(spawnIdx).toBe(aTestIdx);
    expect(chainIdx).toBe(aTestIdx);
    expect(unattachedIdx).toBeGreaterThan(aTestIdx);
    expect(res.slices.filter((s) => s.files.includes('test/helpers/cli-spawn.ts')).length).toBe(1);
    expect(res.slices.filter((s) => s.files.includes('test/helpers/chain.ts')).length).toBe(1);
    expect(res.slices[aTestIdx]!.source_lines).toBeLessThanOrEqual(2);
  }, 30_000);

  test('implementing class re-declaring an optional-param interface method avoids false reverse hard edge', () => {
    // 1. Single-line repro with --cap 1 (line_count_mode=added: 1 line each, 2 combined > cap 1)
    const oneLineRepo = initBaseRepo();
    writeFileRel(oneLineRepo.repo, 'src/engine.ts', 'export interface Engine { a(): void; }\n');
    writeFileRel(
      oneLineRepo.repo,
      'src/impl.ts',
      "import type { Engine } from './engine'; export class Impl implements Engine { a(): void {} }\n",
    );
    commitAll(oneLineRepo.repo, 'base single-line engine and impl');
    git(oneLineRepo.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(
      oneLineRepo.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
        limits: { line_count_mode: 'added' },
      }),
    );
    writeFileRel(oneLineRepo.repo, 'src/engine.ts', 'export interface Engine { a(x?: number): void; b(): void; }\n');
    writeFileRel(
      oneLineRepo.repo,
      'src/impl.ts',
      "import type { Engine } from './engine'; export class Impl implements Engine { a(x?: number): void { void x; } b(): void {} }\n",
    );
    commitAll(oneLineRepo.repo, 'trunk single-line optional param + required b()');

    const cap1Plan = runPort(['plan', '--trust', 'worktree', '--cap', '1', '--json'], {
      cwd: oneLineRepo.repo,
      stateRoot: oneLineRepo.stateRoot,
    });
    expect(cap1Plan.status).toBe(0);
    const cap1Res = JSON.parse(cap1Plan.stdout).result as {
      dep_order: string;
      oversized_sccs: unknown[];
      slices: Array<{ id: string; files: string[]; depends_on_slices: string[] }>;
    };
    expect(cap1Res.dep_order).toBe('static');
    expect(cap1Res.oversized_sccs).toEqual([]);
    expect(cap1Res.slices.length).toBe(2);
    expect(cap1Res.slices[0]!.files).toEqual(['src/impl.ts']);
    expect(cap1Res.slices[1]!.files).toEqual(['src/engine.ts']);
    expect(cap1Res.slices[1]!.depends_on_slices).toContain(cap1Res.slices[0]!.id);

    // 2. Multi-line repro (default changed mode: 3 changed lines each, 6 combined > cap 3)
    const repo = initBaseRepo();
    writeFileRel(repo.repo, 'src/engine.ts', 'export interface Engine {\n  a(): void;\n}\n');
    writeFileRel(
      repo.repo,
      'src/impl.ts',
      "import type { Engine } from './engine';\nexport class Impl implements Engine {\n  public async a(): Promise<void> {}\n}\n",
    );
    commitAll(repo.repo, 'base engine and impl');
    git(repo.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(
      repo.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
      }),
    );
    writeFileRel(repo.repo, 'src/engine.ts', 'export interface Engine {\n  a(x?: number): void;\n  b(): void;\n}\n');
    writeFileRel(
      repo.repo,
      'src/impl.ts',
      "import type { Engine } from './engine';\nexport class Impl implements Engine {\n  public async a(x?: number): Promise<void> { void x; }\n  b(): void {}\n}\n",
    );
    commitAll(repo.repo, 'trunk adds optional param to a() and required b()');

    const planJson = runPort(['plan', '--trust', 'worktree', '--cap', '3', '--json'], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
    });
    expect(planJson.status).toBe(0);
    const res = JSON.parse(planJson.stdout).result as {
      dep_order: string;
      oversized_sccs: unknown[];
      slices: Array<{ id: string; files: string[]; depends_on_slices: string[] }>;
    };
    expect(res.dep_order).toBe('static');
    expect(res.oversized_sccs).toEqual([]);
    expect(res.slices.length).toBe(2);
    expect(res.slices[0]!.files).toEqual(['src/impl.ts']);
    expect(res.slices[1]!.files).toEqual(['src/engine.ts']);
    expect(res.slices[1]!.depends_on_slices).toContain(res.slices[0]!.id);

    // Positive control: a caller passing the new optional argument e.a(42) DOES land after engine.ts
    writeFileRel(
      repo.repo,
      'src/acaller.ts',
      "import type { Engine } from './engine';\nexport function run(e: Engine): void {\n  e.a(42);\n}\n",
    );
    commitAll(repo.repo, 'caller passes new optional argument to e.a(42)');
    const callerPlan = runPort(['plan', '--trust', 'worktree', '--cap', '4', '--json'], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
    });
    expect(callerPlan.status).toBe(0);
    const cRes = JSON.parse(callerPlan.stdout).result as {
      slices: Array<{ id: string; files: string[]; depends_on_slices: string[] }>;
    };
    const implIdx = cRes.slices.findIndex((s) => s.files.includes('src/impl.ts'));
    const engIdx = cRes.slices.findIndex((s) => s.files.includes('src/engine.ts'));
    const callIdx = cRes.slices.findIndex((s) => s.files.includes('src/acaller.ts'));
    expect(implIdx).toBeLessThan(engIdx);
    expect(engIdx).toBeLessThan(callIdx);
  }, 30_000);

  test('member-hunk SCC peeling splits large files in a real oversized cycle with byte-exact git-apply patches', () => {
    const repo = initBaseRepo();
    writeFileRel(repo.repo, 'src/util.ts', 'export function norm(n: number): number {\n  return n;\n}\n');
    writeFileRel(repo.repo, 'src/engine.ts', 'export interface Engine {\n  a(): void;\n}\n');
    writeFileRel(
      repo.repo,
      'src/big-impl.ts',
      "import type { Engine } from './engine';\n\nexport class BigImpl implements Engine {\n  a(): void {}\n}\n",
    );
    commitAll(repo.repo, 'base 4-file cycle setup');
    const baseBigImpl = fs.readFileSync(path.join(repo.repo, 'src/big-impl.ts'), 'utf8');

    git(repo.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(
      repo.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
      }),
    );

    const methodSigs = Array.from({ length: 20 }, (_, i) => '  m' + (i + 1) + '(): number;').join('\n');
    const methodImpls = Array.from({ length: 20 }, (_, i) => {
      const idx = i + 1;
      const expr = idx === 1 ? 'norm(1)' : String(idx);
      return '  m' + idx + '(): number {\n    const base = ' + expr + ';\n    return base + ' + idx + ';\n  }';
    }).join('\n');

    writeFileRel(
      repo.repo,
      'src/util.ts',
      'export function norm(n: number): number {\n  return n * 2;\n}\nexport function tag(): string {\n  return "ok";\n}\n',
    );
    writeFileRel(
      repo.repo,
      'src/engine.ts',
      'export interface Engine {\n  a(): void;\n' + methodSigs + '\n  helperTarget(): void;\n}\n',
    );
    writeFileRel(
      repo.repo,
      'src/helper.ts',
      "import type { Engine } from './engine';\nexport function helperFn(e?: Engine): void {\n  if (e) e.helperTarget();\n}\n",
    );
    const trunkBigImpl = [
      "import type { Engine } from './engine';",
      "import { helperFn } from './helper';",
      "import { norm } from './util';",
      '',
      'export class BigImpl implements Engine {',
      '  a(): void {}',
      methodImpls,
      '  helperTarget(): void {',
      '    const ready = true;',
      '    if (ready) {',
      '      helperFn(this);',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n');
    writeFileRel(repo.repo, 'src/big-impl.ts', trunkBigImpl);
    commitAll(repo.repo, 'trunk creates real >90-line cycle across big-impl, helper, and engine');

    const planText = runPort(['plan', '--trust', 'worktree', '--cap', '60'], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
    });
    expect(planText.status).toBe(0);
    expect(planText.stdout).toContain('PORT: cmd=plan status=ok');
    expect(planText.stdout).toContain('Sub-file Parts');

    const planJson = runPort(['plan', '--trust', 'worktree', '--cap', '60', '--json'], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
    });
    expect(planJson.status).toBe(0);
    const res = JSON.parse(planJson.stdout).result as {
      dep_order: string;
      oversized_sccs: unknown[];
      slices: Array<{
        id: string;
        members: string[];
        files: string[];
        file_parts?: Array<{
          path: string;
          part_id: string;
          part_index: number;
          total_parts: number;
          lines: number;
          members: string[];
          ranges: Array<{ start_line: number; end_line: number }>;
          patch: string;
        }>;
        source_lines: number;
        depends_on_slices: string[];
      }>;
    };
    expect(res.dep_order).toBe('static');
    expect(res.oversized_sccs).toEqual([]);
    for (const s of res.slices) {
      expect(s.source_lines).toBeLessThanOrEqual(60);
    }

    const partSlices = res.slices
      .map((s, idx) => ({ idx, slice: s, part: s.file_parts?.find((fp) => fp.path === 'src/big-impl.ts') }))
      .filter((x): x is { idx: number; slice: typeof res.slices[number]; part: NonNullable<typeof res.slices[number]['file_parts']>[number] } => Boolean(x.part));
    expect(partSlices.length).toBeGreaterThanOrEqual(2);
    expect(partSlices[0]!.part.part_id).toBe('src/big-impl.ts#part-1');
    expect(partSlices[partSlices.length - 1]!.part.part_id).toBe('src/big-impl.ts#part-final');

    const engIdx = res.slices.findIndex((s) => s.files.includes('src/engine.ts'));
    const helperIdx = res.slices.findIndex((s) => s.files.includes('src/helper.ts'));
    expect(partSlices[0]!.idx).toBeLessThan(engIdx);
    expect(partSlices[partSlices.length - 1]!.idx).toBe(engIdx);
    expect(helperIdx).toBe(engIdx);
    for (const ps of partSlices) {
      expect(ps.slice.files).not.toContain('src/big-impl.ts');
      expect(ps.part.members.length).toBeGreaterThan(0);
      expect(ps.part.ranges.length).toBeGreaterThan(0);
    }

    // 1. Verify sequential patch application via diff.applyPatch reproduces exact byte-identical trunk
    let reconstructed = baseBigImpl;
    for (const ps of partSlices) {
      const next = applyPatch(reconstructed, ps.part.patch);
      expect(typeof next).toBe('string');
      reconstructed = next as string;
    }
    expect(reconstructed).toBe(trunkBigImpl);

    // 2. Verify sequential patch application via real `git apply` on a clean base checkout matches trunk byte-for-byte
    const applyDir = makeTempDir('gstack-port-apply-');
    const wt = path.join(applyDir, 'wt');
    git(applyDir, ['clone', '-q', '-c', 'core.autocrlf=false', repo.repo, wt]);
    git(wt, ['checkout', '-q', 'main']);
    for (const ps of partSlices) {
      const patchFile = path.join(applyDir, 'p' + ps.part.part_index + '.patch');
      fs.writeFileSync(patchFile, ps.part.patch, 'utf8');
      git(wt, ['apply', patchFile]);
    }
    expect(fs.readFileSync(path.join(wt, 'src/big-impl.ts'), 'utf8')).toBe(trunkBigImpl);

    // 3. status remains backward-compatible and succeeds cleanly with split plans
    const stJson = runPort(['status', '--trust', 'worktree', '--json'], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
    });
    expect(stJson.status).toBe(0);
    const st = JSON.parse(stJson.stdout).result as { slices_planned: number | null; plan_error?: string };
    expect(st.plan_error).toBeUndefined();
    expect(st.slices_planned).toBeGreaterThan(0);
  }, 45_000);

  test('split-file recipes preserve executable mode, track intermediate part landing in status, and withhold patches under --public-safe --write', () => {
    // 1. Unit check: new executable split file emits mode 100755
    const newExecPatch = buildGitUnifiedPatch('bin/tool.ts', true, '', '#!/usr/bin/env bun\nexport const v = 1;\n', { newMode: '100755' });
    expect(newExecPatch).toContain('new file mode 100755');

    // 2. Integration: oversized SCC with executable mode transition (100644 -> 100755)
    const repo = initBaseRepo();
    const baseBigCli = [
      '#!/usr/bin/env bun',
      'import type { Engine } from "./engine";',
      'export class BigCli implements Engine {',
      '  baseRun(): number { return 0; }',
      '}',
      '',
    ].join('\n');
    const trunkBigCliLines = [
      '#!/usr/bin/env bun',
      'import type { Engine } from "./engine";',
      'export class BigCli implements Engine {',
      '  baseRun(): number { return 0; }',
      '  // Sentinel marker for public-safe redaction verification',
    ];
    for (let i = 1; i <= 5; i++) {
      trunkBigCliLines.push(
        `  cmd${i}(v: number): number {`,
        `    const x = v + ${i};`,
        `    const y = x * 2;`,
        `    const z = y + 3;`,
        `    const w = z - 1;`,
        `    const q = w + ${i};`,
        `    const r = q * 3;`,
        `    return r;`,
        `  }`,
      );
    }
    trunkBigCliLines[1] = 'import type { Engine, OpArg } from "./engine";';
    trunkBigCliLines.push(
      '  requiredOp(x: OpArg): number { return x.v + 99; }',
      '}',
      '',
    );
    const trunkBigCli = trunkBigCliLines.join('\n');

    writeFileRel(
      repo.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
        limits: { cap_source_lines: 45 },
      }),
    );
    writeFileRel(repo.repo, 'src/engine.ts', 'export interface Engine { baseRun(): number; }\n');
    writeFileRel(repo.repo, 'src/big-cli.ts', baseBigCli);
    commitAll(repo.repo, 'base engine and big-cli', '2026-12-04T01:00:00Z');

    git(repo.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(repo.repo, 'src/engine.ts', 'export interface OpArg { v: number; }\nexport interface Engine { baseRun(): number; requiredOp(x: OpArg): number; }\n');
    writeFileRel(repo.repo, 'src/big-cli.ts', trunkBigCli);
    if (process.platform !== 'win32') fs.chmodSync(path.join(repo.repo, 'src/big-cli.ts'), 0o755);
    git(repo.repo, ['add', '-A']);
    git(repo.repo, ['update-index', '--chmod=+x', 'src/big-cli.ts']);
    git(repo.repo, ['commit', '-q', '-m', 'trunk engine and executable big-cli'], {
      GIT_AUTHOR_DATE: '2026-12-04T02:00:00Z',
      GIT_COMMITTER_DATE: '2026-12-04T02:00:00Z',
    });
    git(repo.repo, ['checkout', '-q', 'main']);

    // Pre-create private plan target with loose 0644 permissions to verify atomic 0600 replacement
    const privPlanPath = path.join(repo.repo, '.gstack', 'private-plan.json');
    fs.writeFileSync(privPlanPath, 'old', { mode: 0o644 });
    const planRes = runPort(['plan', '--trust', 'worktree', '--cap', '45', '--json', '--write', privPlanPath], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
    });
    expect(planRes.status).toBe(0);
    if (process.platform !== 'win32') {
      expect(fs.statSync(privPlanPath).mode & 0o777).toBe(0o600);
    }
    const plan = JSON.parse(fs.readFileSync(privPlanPath, 'utf8')) as {
      slices: Array<{
        id: string;
        files: string[];
        file_parts?: Array<{
          path: string;
          part_id: string;
          part_index: number;
          total_parts: number;
          patch: string;
          expected_blob_oid?: string;
          expected_mode?: string;
        }>;
      }>;
    };
    const partSlices = plan.slices
      .map((s) => ({ slice: s, part: s.file_parts?.find((fp) => fp.path === 'src/big-cli.ts') }))
      .filter((x): x is { slice: typeof plan.slices[number]; part: NonNullable<typeof plan.slices[number]['file_parts']>[number] } => Boolean(x.part));
    expect(partSlices.length).toBeGreaterThanOrEqual(2);
    expect(partSlices[0]!.part.patch).toContain('old mode 100644');
    expect(partSlices[0]!.part.patch).toContain('new mode 100755');
    expect(partSlices[0]!.part.expected_mode).toBe('100755');
    expect(partSlices[0]!.part.expected_blob_oid).toMatch(/^[0-9a-f]{40}$/);

    // Verify --public-safe --write and --public-safe --json withhold raw source patches and use 0600
    const pubPlanPath = path.join(repo.repo, '.gstack', 'public-plan.json');
    const pubRes = runPort(['plan', '--trust', 'worktree', '--cap', '45', '--public-safe', '--json', '--write', pubPlanPath], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
    });
    expect(pubRes.status).toBe(0);
    if (process.platform !== 'win32') {
      expect(fs.statSync(pubPlanPath).mode & 0o777).toBe(0o600);
    }
    const pubDisk = fs.readFileSync(pubPlanPath, 'utf8');
    expect(pubDisk).toContain('[withheld in --public-safe mode]');
    expect(pubDisk).not.toContain('Sentinel marker for public-safe redaction');
    expect(pubDisk).not.toContain(repo.repo);
    expect(pubRes.stdout).toContain('[withheld in --public-safe mode]');
    expect(pubRes.stdout).not.toContain('Sentinel marker for public-safe redaction');

    // Remove scratch plan files before git apply + status checks
    fs.unlinkSync(privPlanPath);
    fs.unlinkSync(pubPlanPath);

    // Apply ONLY Part 1 via git apply --index on main, verify 100755 mode, and check status recognizes Part 1 landed
    const p1File = path.join(makeTempDir('gstack-port-p1-'), 'part1.patch');
    fs.writeFileSync(p1File, partSlices[0]!.part.patch, 'utf8');
    git(repo.repo, ['apply', '--index', p1File]);
    const lsMode = git(repo.repo, ['ls-files', '-s', 'src/big-cli.ts']).trim();
    expect(lsMode.startsWith('100755 ')).toBe(true);
    commitAll(repo.repo, 'land part 1 of big-cli', '2026-12-04T03:00:00Z');

    const stAfterP1 = runPort(['status', '--trust', 'worktree', '--now', '2026-12-04T04:30:00Z', '--json'], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
    });
    expect(stAfterP1.status).toBe(0);
    const st1 = JSON.parse(stAfterP1.stdout).result as {
      slice_progress: Array<{ id: string; landed: boolean; unlanded_paths: string[] }>;
      unlanded_slices: number;
    };
    const p1Prog = st1.slice_progress.find((sp) => sp.id === partSlices[0]!.slice.id);
    const pFinalProg = st1.slice_progress.find((sp) => sp.id === partSlices[partSlices.length - 1]!.slice.id);
    expect(p1Prog?.landed).toBe(true);
    expect(p1Prog?.unlanded_paths).toEqual([]);
    expect(pFinalProg?.landed).toBe(false);

    // Apply remaining parts + src/engine.ts and verify all slices report landed
    for (let i = 1; i < partSlices.length; i++) {
      const pf = path.join(makeTempDir('gstack-port-pn-'), `part${i + 1}.patch`);
      fs.writeFileSync(pf, partSlices[i]!.part.patch, 'utf8');
      git(repo.repo, ['apply', '--index', pf]);
    }
    git(repo.repo, ['checkout', 'port/main', '--', 'src/engine.ts']);
    commitAll(repo.repo, 'land remaining parts', '2026-12-04T04:00:00Z');
    const stAfterAll = runPort(['status', '--trust', 'worktree', '--now', '2026-12-04T04:30:00Z', '--json'], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
    });
    expect(stAfterAll.status).toBe(0);
    const stAll = JSON.parse(stAfterAll.stdout).result as { unlanded_slices: number };
    expect(stAll.unlanded_slices).toBe(0);
  }, 45_000);

  test('readTextBlobsBounded fails closed on missing OIDs or non-git repositories', () => {
    const repo = initBaseRepo();
    expect(() => readTextBlobsBounded(repo.repo, ['deadbeef'.repeat(5)])).toThrow(/missing|cat-file/i);
    const notGit = makeTempDir('gstack-port-nongit-');
    expect(() => readTextBlobsBounded(notGit, ['deadbeef'.repeat(5)])).toThrow(/cat-file/i);
  });

  test('privileged CI events block audit mutants_cmd and plan deps_cmd before worktree checkout, and private worktrees disable hooks', () => {
    const sentinel = path.join(makeTempDir('gstack-port-hook-sentinel-'), 'hook-ran');
    const hooksDir = makeTempDir('gstack-port-hooks-');
    const hookScript = path.join(hooksDir, 'post-checkout');
    fs.writeFileSync(hookScript, `#!/bin/sh\necho ran > "${sentinel.replace(/\\/g, '/')}"\n`, { mode: 0o755 });

    const repo = initBaseRepo();
    writeFileRel(
      repo.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
        commands: {
          deps_cmd: { argv: ['bun', '-e', 'console.log(JSON.stringify({ edges: [] }))'] },
          mutants_cmd: { argv: ['bun', '-e', 'console.log(JSON.stringify({ mutants: [] }))'] },
          parity_test_cmd: { argv: ['bun', '-e', 'console.log("1 pass")'] },
        },
      }),
    );
    writeFileRel(repo.repo, 'src/a.ts', 'export const a = 1;\n');
    commitAll(repo.repo, 'base config', '2026-12-04T01:00:00Z');
    git(repo.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(repo.repo, 'src/a.ts', 'export const a = 2;\n');
    commitAll(repo.repo, 'trunk change', '2026-12-04T02:00:00Z');
    git(repo.repo, ['checkout', '-q', 'main']);
    git(repo.repo, ['config', 'core.hooksPath', hooksDir]);

    const prTargetAudit = runPort(['audit', '--trust', 'worktree', '--list', '--allow-repo-commands', '--json'], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
      env: { GITHUB_EVENT_NAME: 'pull_request_target' },
    });
    expect(prTargetAudit.status).not.toBe(0);
    expect(prTargetAudit.stdout).toContain('PORT_UNSAFE_CI_EVENT');
    expect(fs.existsSync(sentinel)).toBe(false);

    const wfRunPlan = runPort(['plan', '--trust', 'worktree', '--allow-repo-commands', '--json'], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
      env: { GITHUB_EVENT_NAME: 'workflow_run' },
    });
    expect(wfRunPlan.status).not.toBe(0);
    expect(wfRunPlan.stdout).toContain('PORT_UNSAFE_CI_EVENT');
    expect(fs.existsSync(sentinel)).toBe(false);

    // Even in normal local execution, private worktree creation suppresses core.hooksPath
    const localPlan = runPort(['plan', '--trust', 'worktree', '--allow-repo-commands', '--json'], {
      cwd: repo.repo,
      stateRoot: repo.stateRoot,
    });
    expect(localPlan.status).toBe(0);
    expect(fs.existsSync(sentinel)).toBe(false);
  }, 45_000);

  test('Go nonverbose FAIL rejects Jest module-load headers and loadResumeJournal repairs torn trailing lines', () => {
    const jestModuleErr = [
      'FAIL tests/port.test.ts',
      '  ● Test suite failed to run',
      "    Cannot find module './missing'",
      'Test Suites: 1 failed, 1 total',
      'Tests:       0 total',
    ].join('\n');
    const jestSummary = parseParityTestSummary(Buffer.from(jestModuleErr), 1, ['tests/port.test.ts']);
    expect(jestSummary.failedCases).toBe(0);
    expect(jestSummary.executedCases).toBe(0);

    const goFail = 'FAIL\texample.com/pkg/math\t0.042s\n';
    const goSummary = parseParityTestSummary(Buffer.from(goFail), 1, ['pkg/math_test.go']);
    expect(goSummary.failedCases).toBe(1);
    expect(goSummary.executedCases).toBe(1);

    const tmpState = makeTempDir('gstack-port-journal-');
    const runId = 'run-torn-1';
    const journalPath = path.join(tmpState, `audit-${runId}.jsonl`);
    const header = {
      type: 'header',
      schema_version: 1,
      run_id: runId,
      tree_oid: 'a'.repeat(40),
      head_oid: 'b'.repeat(40),
      config_sha: 'c'.repeat(64),
      catalog_sha: 'd'.repeat(64),
      expected_ids: ['m1', 'm2'],
      created_at: '2026-12-05T00:00:00.000Z',
    };
    const v1 = {
      type: 'result',
      verdict: { id: 'm1', file: 'src/a.ts', status: 'caught', duration_ms: 10 },
    };
    const v2 = {
      type: 'result',
      verdict: { id: 'm2', file: 'src/a.ts', status: 'caught', duration_ms: 12 },
    };
    // Simulate a mid-write crash leaving a torn trailing JSON line with no newline
    fs.writeFileSync(
      journalPath,
      JSON.stringify(header) + '\n' + JSON.stringify(v1) + '\n{"type":"result","verdict":{"id":"m2"',
      { mode: 0o600 },
    );
    const expected = {
      treeOid: 'a'.repeat(40),
      configSha: 'c'.repeat(64),
      catalogSha: 'd'.repeat(64),
      expectedIds: ['m1', 'm2'],
    };
    const loaded1 = loadResumeJournal(tmpState, runId, expected);
    expect(loaded1.completed.size).toBe(1);
    expect(loaded1.completed.has('m1')).toBe(true);
    expect(fs.readFileSync(journalPath, 'utf8').endsWith('\n')).toBe(true);

    // Subsequent append lands cleanly on a new line and is recovered on a second resume
    fs.appendFileSync(journalPath, JSON.stringify(v2) + '\n');
    const loaded2 = loadResumeJournal(tmpState, runId, expected);
    expect(loaded2.completed.size).toBe(2);
    expect(loaded2.completed.has('m2')).toBe(true);
  });
});

interface OrderedPlanEnvelope {
  refs: { trunk_sha: string };
  result: {
    merge_base: string;
    oversized_sccs: unknown[];
    slices: Array<JointSliceView & { deleted_files: string[] }>;
  };
}

const TSC_JS = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
const TSC_FLAGS = ['--noEmit', '--strict', '--target', 'esnext', '--module', 'esnext', '--moduleResolution', 'bundler', '--skipLibCheck', '--pretty', 'false'];

/** Base files on `main`, then trunk files (null deletes) on `port/main` with a committed worktree config. */
function initOrderedRepo(base: Record<string, string>, trunk: Record<string, string | null>, testGlobs?: string[]): { repo: string; stateRoot: string } {
  const made = initBaseRepo();
  for (const [rel, content] of Object.entries(base)) writeFileRel(made.repo, rel, content);
  commitAll(made.repo, 'base files');
  git(made.repo, ['checkout', '-q', '-b', 'port/main']);
  const paths = { port_paths: ['src/**'], ...(testGlobs ? { test_globs: testGlobs } : {}) };
  writeFileRel(made.repo, '.gstack/port.json', JSON.stringify({ schema_version: 1, base_branch: 'main', trunk_branch: 'port/main', paths }));
  for (const [rel, content] of Object.entries(trunk)) {
    if (content === null) fs.rmSync(path.join(made.repo, rel));
    else writeFileRel(made.repo, rel, content);
  }
  commitAll(made.repo, 'trunk files');
  return made;
}

function tscErrors(cwd: string): string[] {
  const files = git(cwd, ['ls-files', '*.ts']).split('\n').filter(Boolean);
  const r = spawnSync(process.execPath, [...bunIsolationArgs(), TSC_JS, ...TSC_FLAGS, ...files], { cwd, encoding: 'utf8', timeout: 120_000 });
  const out = (r.stdout ?? '') + (r.stderr ?? '');
  if (r.status !== 0 && !/error TS\d+/.test(out)) throw new Error(`tsc did not run (${r.status}): ${out}`);
  return out.split('\n').filter((l) => /error TS\d+/.test(l));
}

/**
 * Plans at `cap`, then lands the slices one at a time on a clean clone of the merge base. Every slice must fit the
 * cap, every intermediate tree must type-check, and the final tree must equal trunk.
 */
function planAndLandTypeClean(made: { repo: string; stateRoot: string }, cap: number): OrderedPlanEnvelope['result']['slices'] {
  const res = runPort(['plan', '--trust', 'worktree', '--cap', String(cap), '--json'], { cwd: made.repo, stateRoot: made.stateRoot });
  expect(res.stderr).not.toContain('PORT_SLICE_SCC_OVERSIZED');
  expect(res.status).toBe(0);
  const env = JSON.parse(res.stdout) as OrderedPlanEnvelope;
  expect(env.result.oversized_sccs).toEqual([]);
  const holder = makeTempDir('gstack-port-land-');
  const wt = path.join(holder, 'wt');
  git(holder, ['clone', '-q', '-c', 'core.autocrlf=false', made.repo, wt]);
  git(wt, ['checkout', '-q', '--detach', env.result.merge_base]);
  expect(tscErrors(wt)).toEqual([]);
  for (const slice of env.result.slices) {
    expect(slice.source_lines).toBeLessThanOrEqual(cap);
    for (const f of slice.files) git(wt, ['checkout', env.refs.trunk_sha, '--', f]);
    for (const f of slice.deleted_files) git(wt, ['rm', '-q', '-f', '--ignore-unmatch', '--', f]);
    for (const part of slice.file_parts ?? []) {
      const patchFile = path.join(holder, `s${slice.index}-p${part.part_index}-${path.basename(part.path)}.patch`);
      fs.writeFileSync(patchFile, part.patch, 'utf8');
      git(wt, ['apply', '--index', patchFile]);
    }
    expect({ slice: slice.index, errors: tscErrors(wt) }).toEqual({ slice: slice.index, errors: [] });
  }
  git(wt, ['add', '-A']);
  expect(git(wt, ['diff', '--cached', '--name-only', env.refs.trunk_sha, '--', 'src', 'test'])).toBe('');
  return env.result.slices;
}

const pad = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `export const ${prefix}${i} = ${i};\n`).join('');
const ENGINE_BASE = 'export interface Engine {\n  a(): void;\n}\n';

describe('bin/gstack-port plan keeps every intermediate slice type-clean', () => {
  test('an interface and its implementer that exceed the cap together are split member by member', () => {
    const made = initOrderedRepo(
      {
        'src/engine.ts': ENGINE_BASE,
        'src/impl.ts': "import type { Engine } from './engine';\n\nexport class Impl implements Engine {\n  a(): void {}\n}\n",
      },
      {
        'src/engine.ts': 'export interface Row {\n  id: number;\n}\n\nexport interface Engine {\n  a(): void;\n  m1(): Row;\n  m2(): Row;\n}\n',
        'src/impl.ts':
          "import type { Engine, Row } from './engine';\n\nexport class Impl implements Engine {\n  a(): void {}\n  m1(): Row {\n    return { id: 1 };\n  }\n  m2(): Row {\n    return { id: 2 };\n  }\n}\n",
      },
    );
    for (const cap of [10, 8]) {
      const slices = planAndLandTypeClean(made, cap);
      expect(slices.length).toBeGreaterThan(1);
      expect(slices.some((s) => (s.file_parts ?? []).length > 0)).toBe(true);
    }
  }, 120_000);

  test('a declaration that moves inside a split file is never missing or declared twice between slices', () => {
    const label = "export function label(): string {\n  return 'impl';\n}\n";
    const made = initOrderedRepo(
      {
        'src/engine.ts': ENGINE_BASE,
        'src/impl.ts': "import type { Engine } from './engine';\n\n" + label + '\nexport class Impl implements Engine {\n  a(): void {}\n}\n',
        'src/use.ts': "import { label } from './impl';\nexport const used = label();\n",
      },
      {
        'src/engine.ts': 'export interface Row {\n  id: number;\n}\n\nexport interface Engine {\n  a(): void;\n  m1(): Row;\n  m2(): Row;\n}\n',
        'src/impl.ts':
          "import type { Engine, Row } from './engine';\n\nexport class Impl implements Engine {\n  a(): void {}\n  m1(): Row {\n    return { id: 1 };\n  }\n  m2(): Row {\n    return { id: 2 };\n  }\n}\n\n" +
          label,
      },
    );
    for (const cap of [12, 10]) {
      const slices = planAndLandTypeClean(made, cap);
      const moved = /^[+-]export function label/m;
      const touching = slices.filter((s) => (s.file_parts ?? []).some((p) => p.path === 'src/impl.ts' && moved.test(p.patch)));
      expect({ cap, slicesMovingLabel: touching.length }).toEqual({ cap, slicesMovingLabel: 1 });
    }
  }, 120_000);

  test('a removed export lands after its source and test-helper importers stop using it', () => {
    const made = initOrderedRepo(
      {
        'src/a.ts': 'export function keep(): number {\n  return 1;\n}\nexport function gone(): number {\n  return 2;\n}\n',
        'src/z.ts': "import { gone, keep } from './a';\nexport const total = gone() + keep();\n",
        'test/helpers/zh.ts': "import { gone } from '../../src/a';\nexport const helperValue = gone();\n",
        'test/helpers/arm.ts': 'export function armGone(): number {\n  return 4;\n}\nexport function armKeep(): number {\n  return 5;\n}\n',
        'test/helpers/zn.ts': "import { armGone } from './arm';\nexport const freshValue = armGone();\n",
      },
      {
        'src/a.ts': 'export function keep(): number {\n  return 1;\n}\n' + pad('A', 5),
        'src/z.ts': "import { keep } from './a';\nexport const total = keep();\n" + pad('Z', 4),
        'src/zc.ts': 'export function fresh(): number {\n  return 3;\n}\n' + pad('C', 3),
        'test/helpers/zh.ts': "import { keep } from '../../src/a';\nexport const helperValue = keep();\n",
        'test/helpers/arm.ts': 'export function armKeep(): number {\n  return 5;\n}\n',
        'test/helpers/zn.ts': "import { fresh } from '../../src/zc';\nexport const freshValue = fresh();\n",
      },
      ['test/**'],
    );
    const slices = planAndLandTypeClean(made, 8);
    const at = (file: string) => slices.findIndex((s) => s.files.includes(file));
    expect(at('src/z.ts')).toBeGreaterThanOrEqual(0);
    expect(at('src/z.ts')).toBeLessThan(at('src/a.ts'));
    expect(at('test/helpers/zh.ts')).toBeGreaterThanOrEqual(0);
    expect(at('test/helpers/zh.ts')).toBeLessThanOrEqual(at('src/a.ts'));
    expect(at('test/helpers/zn.ts')).toBeGreaterThanOrEqual(at('src/zc.ts'));
    expect(at('test/helpers/arm.ts')).toBeGreaterThanOrEqual(at('test/helpers/zn.ts'));

    const clean = runPort(['plan', '--trust', 'worktree', '--cap', '8'], { cwd: made.repo, stateRoot: made.stateRoot });
    expect(clean.stdout).toContain('Base ancestor of trunk: yes');
    expect(clean.stdout).not.toContain('WARNING: base is not an ancestor of trunk');
    git(made.repo, ['checkout', '-q', 'main']);
    writeFileRel(made.repo, 'README.md', '# sample repo\n\nmoved on\n');
    commitAll(made.repo, 'main moves on');
    git(made.repo, ['checkout', '-q', 'port/main']);
    const diverged = runPort(['plan', '--trust', 'worktree', '--cap', '8'], { cwd: made.repo, stateRoot: made.stateRoot });
    expect(diverged.status).toBe(0);
    expect(diverged.stdout).toContain('WARNING: base is not an ancestor of trunk');
  }, 120_000);

  test('new members reached through unchanged files, property chains, and inline import types land first', () => {
    const made = initOrderedRepo(
      {
        'src/engine.ts': ENGINE_BASE,
        'src/wide.ts': "import type { Engine } from './engine';\nexport interface Wide extends Engine {}\n",
        'src/ctx.ts': "import type { Engine } from './engine';\nexport interface Ctx {\n  engine: Engine;\n}\n",
        'src/x.ts': 'export interface T {\n  id: number;\n}\n',
        'src/a-pick.ts': "import type { Wide } from './wide';\nexport type OnlyA = Pick<Wide, 'a'>;\n",
        'src/a-rec.ts': "import type { Wide } from './wide';\nexport const LABELS: Partial<Record<keyof Wide, string>> = {\n  a: 'a',\n};\n",
        'src/a-chain.ts': "import type { Ctx } from './ctx';\nexport function run(ctx: Ctx): void {\n  ctx.engine.a();\n}\n",
        'src/a-inline.ts': "export function show(v: import('./x').T): number {\n  return v.id;\n}\n",
      },
      {
        'src/engine.ts': 'export interface Engine {\n  a(): void;\n  b(): void;\n}\n' + pad('E', 4),
        'src/x.ts': 'export interface T {\n  id: number;\n}\nexport interface NewT {\n  name: string;\n}\n' + pad('X', 2),
        'src/a-pick.ts': "import type { Wide } from './wide';\nexport type OnlyA = Pick<Wide, 'a'>;\nexport type OnlyB = Pick<Wide, 'b'>;\n" + pad('P', 4),
        'src/a-rec.ts':
          "import type { Wide } from './wide';\nexport const LABELS: Partial<Record<keyof Wide, string>> = {\n  a: 'a',\n  b: 'b',\n};\n" + pad('R', 4),
        'src/a-chain.ts': "import type { Ctx } from './ctx';\nexport function run(ctx: Ctx): void {\n  ctx.engine.a();\n  ctx.engine.b();\n}\n" + pad('H', 4),
        'src/a-inline.ts':
          "export function show(v: import('./x').T): number {\n  return v.id;\n}\nexport function showNew(v: import('./x').NewT): string {\n  return v.name;\n}\n" +
          pad('I', 2),
      },
    );
    const slices = planAndLandTypeClean(made, 6);
    const at = (file: string) => slices.findIndex((s) => s.files.includes(file));
    for (const user of ['src/a-pick.ts', 'src/a-rec.ts', 'src/a-chain.ts']) {
      expect({ user, after: at(user) > at('src/engine.ts') }).toEqual({ user, after: true });
    }
    expect(at('src/a-inline.ts')).toBeGreaterThan(at('src/x.ts'));
  }, 120_000);

  test('plan output is labelled a draft and every slice unverified, in JSON, text, and the written file', () => {
    const made = initOrderedRepo({}, { 'src/one.ts': pad('ONE', 4), 'src/two.ts': pad('TWO', 4) });
    const writePath = path.join(makeTempDir('gstack-port-plan-'), 'plan.json');
    const json = runPort(['plan', '--trust', 'worktree', '--cap', '4', '--json', '--write', writePath], { cwd: made.repo, stateRoot: made.stateRoot });
    expect(json.status).toBe(0);
    const written = JSON.parse(fs.readFileSync(writePath, 'utf8')) as { result?: unknown };
    for (const result of [JSON.parse(json.stdout).result, written.result ?? written] as Array<{ plan_status: string; slices: Array<Record<string, unknown>> }>) {
      expect(result.plan_status).toBe('draft');
      expect(result.slices.length).toBe(2);
      for (const slice of result.slices) {
        expect(slice.verification).toBe('unverified');
        expect(slice.status).toBeUndefined();
      }
    }

    const text = runPort(['plan', '--trust', 'worktree', '--cap', '4'], { cwd: made.repo, stateRoot: made.stateRoot });
    expect(text.status).toBe(0);
    expect(text.stdout).toContain(PLAN_DRAFT_NOTE);
    expect(text.stdout).toContain('PORT: cmd=plan status=ok');
    const body = text.stdout.split('\n').filter((l) => !l.startsWith('PORT: '));
    const rows = body.filter((l) => /^\| \d+ \| slice-/.test(l));
    expect(rows.length).toBe(2);
    for (const row of rows) expect(row.endsWith('| unverified |')).toBe(true);
    for (const line of body) {
      expect(line).not.toMatch(/ready to cut/i);
      expect(line).not.toMatch(/(?:^|[\s|=:])ok(?:$|[\s|,.])/i);
    }
    expect(body.join('\n')).toContain('every slice is unverified');
  }, 60_000);

  test('check-slice counts changed lines with the minimal diff, never more than a planned part could', () => {
    const noisy = (seed: number) => {
      let x = seed;
      return Array.from({ length: 600 }, (_, i) => {
        x = (x * 48271) % 2147483647;
        return `export const v${i % 7} = ${x % 12};\n`;
      }).join('');
    };
    const made = initOrderedRepo({ 'src/noisy.ts': noisy(1) }, { 'src/noisy.ts': noisy(2) });
    const changed = (extra: string[]) => {
      const [added, deleted] = git(made.repo, ['diff', '--numstat', ...extra, 'main', 'port/main', '--', 'src/noisy.ts']).split('\t');
      return Number(added) + Number(deleted);
    };
    const minimal = changed(['--minimal']);
    expect(changed([])).toBeGreaterThan(minimal);
    const res = runPort(['check-slice', '--trust', 'worktree', '--base', 'main', '--head', 'port/main', '--json'], { cwd: made.repo, stateRoot: made.stateRoot });
    expect(JSON.parse(res.stdout).result.source_lines).toBe(minimal);
  }, 60_000);

  test('init-config --detect adds a code directory that changed tests import and warns about the ones it leaves out', () => {
    const made = initBaseRepo();
    git(made.repo, ['checkout', '-q', '-b', 'port/main']);
    writeFileRel(made.repo, 'src/core.ts', linesOf('core', 300));
    writeFileRel(made.repo, 'scripts/helper.ts', linesOf('helper', 40));
    writeFileRel(made.repo, 'tools/extra.ts', linesOf('extra', 5));
    writeFileRel(made.repo, 'test/core.test.ts', "import { helper_0 } from '../scripts/helper';\nexport const seen = helper_0;\n");
    commitAll(made.repo, 'add src, scripts, tools, and a test importing scripts');
    const det = runPort(['init-config', '--detect', '--base', 'main', '--trunk', 'port/main', '--json'], { cwd: made.repo, stateRoot: made.stateRoot });
    expect(det.status).toBe(0);
    const result = JSON.parse(det.stdout).result as { config: { paths: { port_paths: string[] } }; evidence: Array<{ field: string; value: unknown; evidence: string }> };
    expect(result.config.paths.port_paths).toEqual(['src/**', 'scripts/**']);
    expect(result.evidence.find((e) => e.field === 'paths.port_paths (added)')?.evidence).toContain('scripts/** (1 test file)');
    const leftOut = result.evidence.find((e) => e.field === 'paths.port_paths (left out)');
    expect(leftOut?.value).toEqual(['tools/**']);
    expect(leftOut?.evidence).toContain('WARNING: changed code directories outside the detected scope: tools/** (+5)');
  }, 60_000);
});
