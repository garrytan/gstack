/**
 * Claude Code runs gstack's hook shims through /bin/sh. A shim that does not
 * parse exits 2, which for a PreToolUse hook blocks the tool call in every
 * session. bin/gstack-hook-check parses every hook setup registers (the shim
 * with the interpreter its shebang names, and each TypeScript entry it runs
 * bundled with its local imports), and setup registers the hooks that parse,
 * refuses the rest with file and line, and exits non-zero.
 *
 * The setup tests run the real hook sections of setup (canonical root, gate,
 * heal, SessionStart, plan-tune and Stop registration, and the final refusal)
 * against a fixture install and a temp settings.json; driving all of ./setup
 * (builds, browser install) here is disproportionate.
 *
 * Windows lane (force-included in scripts/lib/windows-curation.ts): the
 * checker reports paths in Git Bash's spelling (/c/x), so expectations go
 * through shellPath (lib/path-spelling.ts), and bash gets forward slashes.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { shellPath } from '../lib/path-spelling';

const ROOT = path.resolve(import.meta.dir, '..');
const CHECK = path.join(ROOT, 'bin', 'gstack-hook-check');
const SETUP = fs.readFileSync(path.join(ROOT, 'setup'), 'utf8');
const posix = (value: string) => value.replace(/\\/g, '/');

function slice(from: string, to: string | null): string {
  const start = SETUP.indexOf(from);
  expect(start).toBeGreaterThan(-1);
  const end = to === null ? SETUP.length : SETUP.indexOf(to, start);
  expect(end).toBeGreaterThan(start);
  return SETUP.slice(start, end);
}

const HOOK_SECTIONS = [
  slice('_bun_path() {', '\n}\n') + '\n}\n',
  slice('_setup_ready_line() {', '\n}\n') + '\n}\n',
  slice('CANONICAL_GSTACK_ROOT="$(gstack_canonical_claude_root)"', '# ─── GBrain detection'),
  slice('# 11. Plan-tune cathedral hook install', '# ─── Redact pre-push guard consent'),
  slice('if [ -n "${_HOOK_REFUSED:-}" ]; then', null),
].join('\n');

function listHooks(root: string, setupFile?: string): string[] {
  const args = setupFile ? ['--setup', setupFile, '--list', root] : ['--list', root];
  const r = spawnSync('bash', [CHECK, ...args], { encoding: 'utf8', timeout: 15_000 });
  expect(r.status).toBe(0);
  return r.stdout.trim().split('\n');
}

const bases: string[] = [];
afterEach(() => { for (const b of bases.splice(0)) fs.rmSync(b, { recursive: true, force: true }); });

const HOOKS = listHooks(ROOT);

/** Skills whose frontmatter registers a hook command. */
const SKILLS_WITH_HOOKS = fs.readdirSync(ROOT).filter((dir) => {
  const skill = path.join(ROOT, dir, 'SKILL.md');
  return fs.existsSync(skill) && /^---\n[\s\S]*?^\s*command:[\s\S]*?\n---/m.test(fs.readFileSync(skill, 'utf8'));
});

/** A gstack tree with the real hook shims and skill frontmatter, sourced helpers, and trivial TypeScript entries. */
function fixtureTree(root: string) {
  for (const hook of HOOKS) {
    fs.mkdirSync(path.dirname(path.join(root, hook)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, hook), path.join(root, hook));
    fs.chmodSync(path.join(root, hook), 0o755);
    if (fs.existsSync(path.join(ROOT, `${hook}.ts`))) fs.writeFileSync(path.join(root, `${hook}.ts`), 'export const ok = 1;\n');
    for (const m of fs.readFileSync(path.join(ROOT, hook), 'utf8').matchAll(/\$HERE\/([\w.-]+\.ts)\b/g)) fs.writeFileSync(path.join(root, path.dirname(hook), m[1]!), 'export const ok = 1;\n');
  }
  for (const dir of SKILLS_WITH_HOOKS) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.copyFileSync(path.join(ROOT, dir, 'SKILL.md'), path.join(root, dir, 'SKILL.md'));
  }
  for (const helper of ['careful/bin/hook-extract.sh', 'bin/gstack-state-root.sh']) {
    fs.mkdirSync(path.dirname(path.join(root, helper)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, helper), path.join(root, helper));
  }
  fs.copyFileSync(path.join(ROOT, 'setup'), path.join(root, 'setup'));
}

function tmpBase(): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-gate-'));
  bases.push(base);
  return base;
}

function check(root: string, env: NodeJS.ProcessEnv = {}) {
  const r = spawnSync('bash', [CHECK, root], { encoding: 'utf8', timeout: 30_000, env: { ...process.env, ...env } });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

/**
 * A root Git Bash leaves unconverted: MSYS rewrites a /c/x argument to C:/x as
 * a native program starts, but never one holding ' ` [ ] (msys2-runtime
 * winsup/cygwin/msys2_path_conv.cc), and native Bun cannot open /c/x. The
 * space keeps the path whole on its way into bash from this test: Bun quotes
 * an argument with a space, and the MSYS runtime reads an unquoted ' in its
 * command line as a quote.
 */
const UNCONVERTED_ROOT = "hook root o'brien";
/** A fresh such root, spelled as pwd -P spells it (macOS's /var is /private/var). */
const unconvertedRoot = () => path.join(fs.realpathSync(tmpBase()), UNCONVERTED_ROOT);

/**
 * A Windows bash on a POSIX host for a root Git Bash does not convert:
 * OSTYPE=msys, a cygpath that spells <root> as another directory, and a bun
 * that fails, as bun.exe does, on an argument naming <root> in its shell
 * spelling. The bun maps the cygpath spelling back before it runs the real Bun.
 */
function simulatedWindowsBash(root: string): NodeJS.ProcessEnv {
  const dir = tmpBase();
  const vars = `APOS=${JSON.stringify(root)} LINK=${JSON.stringify(path.join(dir, 'native-spelling'))}`;
  const write = (name: string, body: string[]) => fs.writeFileSync(path.join(dir, name), ['#!/usr/bin/env bash', vars, ...body, ''].join('\n'), { mode: 0o755 });
  write('cygpath', [
    '[ "$1" = -m ] && shift',
    'for p in "$@"; do case "$p" in "$APOS"*) p="$LINK${p#"$APOS"}" ;; esac; printf \'%s\\n\' "$p"; done',
  ]);
  write('bun', [
    'a=()',
    'for x in "$@"; do',
    '  case "$x" in',
    '    --config=NUL) a+=(--config=/dev/null) ;;',
    '    "$LINK"*) a+=("$APOS${x#"$LINK"}") ;;',
    '    *"$APOS"*) echo "error: Module not found \\"$x\\"" >&2; exit 1 ;;',
    '    *) a+=("$x") ;;',
    '  esac',
    'done',
    `exec ${JSON.stringify(process.execPath)} "\${a[@]}"`,
  ]);
  return { OSTYPE: 'msys', PATH: `${dir}${path.delimiter}${process.env.PATH ?? ''}` };
}

describe('gstack-hook-check: the hook list is the registration code', () => {
  test('equals every hook setup resolves for registration plus every gstack path a skill frontmatter command runs', () => {
    const registered = [...SETUP.matchAll(/_hook_command_path (\S+)/g)].map(m => m[1]!.replace(/\W+$/, ''));
    const frontmatter = fs.readdirSync(ROOT).flatMap((dir) => {
      const skill = path.join(ROOT, dir, 'SKILL.md');
      if (!fs.existsSync(skill)) return [];
      const front = fs.readFileSync(skill, 'utf8').match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '';
      return front.split('\n').filter(line => /^\s*command:/.test(line))
        .flatMap(line => [...line.matchAll(/skills\/gstack\/([\w./-]+)/g)].map(m => m[1]!));
    });
    const expected = [...new Set([...registered, ...frontmatter])].sort();
    expect(registered.length).toBeGreaterThanOrEqual(5);
    for (const hook of ['autoplan/bin/phase-publication-hook', 'careful/bin/check-careful.sh',
      'freeze/bin/check-freeze.sh', 'plan-ceo-review/bin/mode-handoff-hook']) expect(frontmatter).toContain(hook);
    expect([...HOOKS].sort()).toEqual(expected);
  });

  test('every shipped hook in this checkout passes', () => {
    const r = check(ROOT);
    expect(r.code).toBe(0);
    expect(r.out.trim().split('\n')).toEqual(HOOKS.map(h => `ok ${h}`));
  });
});

describe('gstack-hook-check: what fails', () => {
  // #3112 (@yuriysan): Git Bash hands native Bun C:/… entry paths, so every
  // TypeScript hook was reported as "bun could not bundle the TypeScript
  // entry" (#3088, #3100). Healthy hooks pass in a root with spaces, and a
  // real syntax error is still rejected with its own diagnostic.
  test('Bun drive-path spellings match the shell lookup keys without hiding a syntax error', () => {
    const root = path.join(tmpBase(), 'hook root with spaces');
    fixtureTree(root);
    const healthy = check(root);
    expect(healthy.out).not.toContain('fail ');
    expect(healthy.code).toBe(0);
    expect(healthy.out.trim().split('\n')).toEqual(HOOKS.map(h => `ok ${h}`));

    fs.writeFileSync(path.join(root, 'hosts/claude/hooks/question-log-hook.ts'), 'export const broken = ;\n');
    const broken = check(root);
    expect(broken.code).toBe(1);
    expect(broken.out).toContain(`fail hosts/claude/hooks/question-log-hook ${shellPath(path.join(root, 'hosts/claude/hooks/question-log-hook.ts'))}:1: `);
    expect(broken.out).not.toContain('bun could not bundle the TypeScript entry');
  }, 90_000); // Git Bash process startup makes two checks slow on Windows.

  // Under a home such as C:\Users\O'Brien, or with MSYS_NO_PATHCONV=1, Bun got
  // each entry as /c/x and every TypeScript hook was reported as "bun could
  // not bundle the TypeScript entry". POSIX hosts run the simulated Windows bash.
  test('entries bundle in a root Git Bash does not convert', () => {
    const root = unconvertedRoot();
    fixtureTree(root);
    const envs = process.platform === 'win32' ? [{}, { MSYS_NO_PATHCONV: '1' }] : [simulatedWindowsBash(root)];
    for (const env of envs) {
      const r = check(root, env);
      expect(r.out).not.toContain('fail ');
      expect(r.code).toBe(0);
      expect(r.out.trim().split('\n')).toEqual(HOOKS.map(h => `ok ${h}`));
    }
  }, 90_000);

  test('a root named like a glob pattern is read literally, not as the sibling it matches', () => {
    const base = fs.realpathSync(tmpBase());
    const root = path.join(base, 'hooks[1]');
    fixtureTree(root);
    fixtureTree(path.join(base, 'hooks1'));
    const envs = process.platform === 'win32' ? [{}] : [{}, simulatedWindowsBash(root)];
    for (const env of envs) {
      const r = check(root, env);
      expect(r.out).not.toContain('fail ');
      expect(r.code).toBe(0);
    }
  }, 90_000);

  test('healthy fixture passes', () => {
    const root = tmpBase();
    fixtureTree(root);
    expect(check(root).code).toBe(0);
  });

  test('a half-merged shell shim fails with its file and line', () => {
    const root = tmpBase();
    fixtureTree(root);
    const shim = path.join(root, 'hosts/claude/hooks/question-preference-hook');
    const lines = fs.readFileSync(shim, 'utf8').split('\n').length;
    fs.appendFileSync(shim, '<<<<<<< HEAD\nif [ -n "$x" ]; then\n');
    const r = check(root);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(new RegExp(`^fail hosts/claude/hooks/question-preference-hook ${shellPath(shim)}:${lines}: syntax error`, 'm'));
  });

  test('a TypeScript entry with a syntax error fails with its file and line', () => {
    const root = tmpBase();
    fixtureTree(root);
    const ts = path.join(root, 'hosts/claude/hooks/timeline-stop-hook.ts');
    fs.writeFileSync(ts, 'export const ok = 1;\nexport const x = {;\n');
    const r = check(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`fail hosts/claude/hooks/timeline-stop-hook ${shellPath(ts)}:2: Expected identifier`);
  });

  test('a broken module the entry imports fails at the imported file', () => {
    const root = tmpBase();
    fixtureTree(root);
    const dir = path.join(root, 'hosts/claude/hooks');
    fs.writeFileSync(path.join(dir, 'question-log-hook.ts'), "import { log } from './hook-log';\nimport { chromium } from 'playwright';\nlog(chromium);\n");
    fs.writeFileSync(path.join(dir, 'hook-log.ts'), 'export function log(x: unknown) {\n  return x +;\n}\n');
    const r = check(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`fail hosts/claude/hooks/question-log-hook ${shellPath(path.join(dir, 'hook-log.ts'))}:2:`);
    expect(r.out).not.toContain('playwright');
  });

  test('a missing local import fails', () => {
    const root = tmpBase();
    fixtureTree(root);
    const entry = path.join(root, 'autoplan/bin/phase-publication-hook.ts');
    fs.writeFileSync(entry, "import { x } from '../../lib/gone';\nconsole.log(x);\n");
    const r = check(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`fail autoplan/bin/phase-publication-hook ${shellPath(entry)}:1: Could not resolve: "../../lib/gone"`);
  });

  test('a missing entry fails instead of being skipped', () => {
    const root = tmpBase();
    fixtureTree(root);
    const entry = path.join(root, 'hosts/claude/hooks/auq-error-fallback-hook.ts');
    fs.rmSync(entry);
    const r = check(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`fail hosts/claude/hooks/auq-error-fallback-hook ${shellPath(entry)}:1: missing TypeScript entry`);
  });

  test('a sourced helper that does not parse fails at the helper', () => {
    const root = tmpBase();
    fixtureTree(root);
    const helper = path.join(root, 'careful/bin/hook-extract.sh');
    fs.appendFileSync(helper, 'if then\n');
    const r = check(root);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(new RegExp(`^fail careful/bin/check-careful.sh ${shellPath(helper)}:\\d+: syntax error`, 'm'));
    expect(r.out).toMatch(new RegExp(`^fail freeze/bin/check-freeze.sh ${shellPath(helper)}:\\d+: syntax error`, 'm'));
  });

  test('a conflict marker inside a heredoc of a transitively sourced helper still parses, and fails', () => {
    const root = tmpBase();
    fixtureTree(root);
    const helper = path.join(root, 'bin/gstack-state-root.sh');
    const lines = fs.readFileSync(helper, 'utf8').split('\n').length;
    fs.appendFileSync(helper, ": <<'EOF'\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\nEOF\n");
    expect(spawnSync('bash', ['-n', helper], { timeout: 10_000 }).status).toBe(0);
    const r = check(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`fail careful/bin/check-careful.sh ${shellPath(helper)}:${lines + 1}: unresolved merge conflict marker`);
    expect(r.out).toContain(`fail bin/gstack-session-update ${shellPath(helper)}:${lines + 1}: unresolved merge conflict marker`);
  });

  test('a conflict marker in a module the TypeScript entry imports fails, even inside a template literal', () => {
    const root = tmpBase();
    fixtureTree(root);
    const dir = path.join(root, 'hosts/claude/hooks');
    fs.writeFileSync(path.join(dir, 'question-log-hook.ts'), "import { msg } from './hook-msg';\nconsole.log(msg);\n");
    fs.writeFileSync(path.join(dir, 'hook-msg.ts'), 'export const msg = `\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> other\n`;\n');
    const r = check(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`fail hosts/claude/hooks/question-log-hook ${shellPath(path.join(dir, 'hook-msg.ts'))}:2: unresolved merge conflict marker`);
  });

  test("the caller's tsconfig.json and bunfig.toml are not read, and a root with spaces works", () => {
    const base = tmpBase();
    const root = path.join(base, 'gstack root');
    fixtureTree(root);
    const caller = path.join(base, 'project');
    fs.mkdirSync(caller);
    fs.writeFileSync(path.join(caller, 'tsconfig.json'), '{ "compilerOptions": { ,,, ');
    fs.writeFileSync(path.join(caller, 'bunfig.toml'), '[[[ not toml');
    const r = spawnSync('bash', [CHECK, root], { cwd: caller, encoding: 'utf8', timeout: 30_000 });
    expect(`${r.stdout}${r.stderr}`).not.toContain('fail ');
    expect(r.status).toBe(0);
  });

  test('a missing shim is reported as missing, not failed (setup already skips registering it)', () => {
    const root = tmpBase();
    fixtureTree(root);
    fs.rmSync(path.join(root, 'hosts/claude/hooks/timeline-stop-hook'));
    const r = check(root);
    expect(r.code).toBe(0);
    expect(r.out).toContain('missing hosts/claude/hooks/timeline-stop-hook');
  });

  // Free Tests 42327570347 shard 8: Bun segfaulted in the bundle probe, and setup
  // reported four healthy hooks as "do not parse". A crash makes the check
  // unavailable (exit 3, like a missing bun); a bun that exits normally without
  // a report still fails every entry it did not report.
  test.skipIf(process.platform === 'win32')('a bun killed by a signal makes the check unavailable instead of failing hooks', () => {
    const root = tmpBase();
    fixtureTree(root);
    const fake = (name: string, body: string) => {
      const file = path.join(tmpBase(), name);
      fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      return file;
    };
    const run = (bun: string) => {
      const r = spawnSync('bash', [CHECK, root], { encoding: 'utf8', timeout: 30_000, env: { ...process.env, GSTACK_HOOK_CHECK_BUN: bun } });
      return { code: r.status, stdout: r.stdout, stderr: r.stderr };
    };
    const crashed = run(fake('bun-segv', 'kill -SEGV $$'));
    expect(crashed.code).toBe(3);
    expect(crashed.stderr).toContain('bun was killed by signal 11 while bundling the TypeScript hook entries, so they cannot be checked');
    expect(crashed.stdout).not.toContain('fail ');
    expect(crashed.stdout).not.toContain('ok hosts/claude/hooks/timeline-stop-hook');
    const helper = path.join(root, 'careful/bin/hook-extract.sh');
    fs.appendFileSync(helper, 'if then\n');
    const brokenShell = run(fake('bun-segv-2', 'kill -SEGV $$'));
    expect(brokenShell.code).toBe(1);
    expect(brokenShell.stdout).toMatch(/^fail careful\/bin\/check-careful\.sh .*: syntax error/m);
    expect(brokenShell.stdout).not.toContain('bun could not bundle the TypeScript entry');
    const silent = run(fake('bun-exit-1', 'exit 1'));
    expect(silent.code).toBe(1);
    expect(silent.stdout).toContain('bun could not bundle the TypeScript entry');
  });

  test.skipIf(process.platform === 'win32')('a failure bun reported before it was killed still fails its hook', () => {
    const root = tmpBase();
    fixtureTree(root);
    const entry = path.join(root, 'hosts/claude/hooks/timeline-stop-hook.ts');
    const bun = path.join(tmpBase(), 'bun-fail-then-segv');
    fs.writeFileSync(bun, `#!/bin/sh\nprintf '%s\\tfail\\t%s:3\\tSyntax error\\n' '${entry}' '${entry}'\nkill -SEGV $$\n`, { mode: 0o755 });
    const r = spawnSync('bash', [CHECK, root], { encoding: 'utf8', timeout: 30_000, env: { ...process.env, GSTACK_HOOK_CHECK_BUN: bun } });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(`fail hosts/claude/hooks/timeline-stop-hook ${entry}:3: Syntax error`);
    expect(r.stdout).not.toContain('bun could not bundle the TypeScript entry');
  });
});

/** The TypeScript files a shim runs, as gstack-hook-check's ts_entries reads them. */
const tsEntries = (shim: string) => [...new Set(fs.readFileSync(shim, 'utf8').split('\n')
  .filter(line => !/^\s*#/.test(line)).flatMap(line => [...line.matchAll(/[\w.-]+\.ts\b/g)].map(m => m[0])))];

/** Every shim that starts Bun on a TypeScript entry: the hooks setup and skills register, plus the opt-in shims beside them (gstack-memorable registers its own). */
const BUN_SHIMS = [...new Set([...HOOKS, ...fs.readdirSync(path.join(ROOT, 'hosts/claude/hooks'))
  .filter(f => !path.extname(f)).map(f => `hosts/claude/hooks/${f}`)])]
  .filter(h => fs.statSync(path.join(ROOT, h), { throwIfNoEntry: false })?.isFile() && tsEntries(path.join(ROOT, h)).length > 0);

describe('hook shims: Bun gets an entry path it can open', () => {
  // Each shim spells its own directory with pwd (/c/x on Git Bash), so under a
  // root Git Bash does not convert every TypeScript hook died in bun.exe with
  // "Module not found" before it ran: the /autoplan Read barrier denied every
  // Read, and the record and gate hooks did nothing. POSIX hosts run the
  // simulated Windows bash.
  test('every shim that runs TypeScript starts its entry in a root Git Bash does not convert', () => {
    expect(BUN_SHIMS.length).toBeGreaterThanOrEqual(13);
    const root = unconvertedRoot();
    for (const shim of BUN_SHIMS) {
      fs.mkdirSync(path.dirname(path.join(root, shim)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, shim), path.join(root, shim));
      fs.chmodSync(path.join(root, shim), 0o755);
      // Emit a valid single-line JSON envelope so fail-closed PreToolUse shims forward it instead of rejecting non-JSON stdout.
      for (const entry of tsEntries(path.join(ROOT, shim))) fs.writeFileSync(path.join(root, path.dirname(shim), entry), 'console.log(\'{"systemMessage":"entry ran"}\');\n');
    }
    const env = { ...process.env, ...(process.platform === 'win32' ? {} : simulatedWindowsBash(root)) };
    // autoplan-stop-gate-publish starts Bun only for a publish no-op.
    const input = JSON.stringify({ tool_input: { command: 'true autoplan-published ceo' } });
    const runs = BUN_SHIMS.map((shim) => {
      const r = spawnSync('bash', [posix(path.join(root, shim))], { input, env, encoding: 'utf8', timeout: 30_000 });
      return `${shim}: ${r.status} ${r.stdout.trim()}`;
    });
    expect(runs).toEqual(BUN_SHIMS.map(shim => `${shim}: 0 {"systemMessage":"entry ran"}`));
  }, 120_000); // Thirteen Git Bash and Bun starts on Windows.
});

describe('setup: registers the hooks that parse, refuses the rest, exits non-zero', () => {
  test('the gate runs before any hook registration is healed or written', () => {
    const gate = SETUP.indexOf('# Hook parse gate');
    const heal = SETUP.indexOf('# Heal-first: prune dead gstack hook entries');
    expect(gate).toBeGreaterThan(-1);
    expect(heal).toBeGreaterThan(gate);
    const writes = [...SETUP.matchAll(/"\$SETTINGS_HOOK" (?:ensure-event|add-event|prune-stale|remove-source)/g)].map(m => m.index!);
    expect(writes.length).toBeGreaterThan(0);
    expect(Math.min(...writes)).toBeGreaterThan(heal);
    expect(SETUP).not.toContain('refusing to register hooks: a hook file does not parse');
  });

  function setupFixture() {
    const base = tmpBase();
    const home = path.join(base, 'home');
    const canonical = path.join(home, '.claude', 'skills', 'gstack');
    fs.mkdirSync(canonical, { recursive: true });
    fs.mkdirSync(path.join(home, '.gstack'), { recursive: true });
    fixtureTree(canonical);
    return { base, home, canonical, settings: path.join(home, '.claude', 'settings.json') };
  }
  type Fx = ReturnType<typeof setupFixture>;

  function runSetupHooks(fx: Fx) {
    const script = [
      'set -e',
      "log() { printf '%s\\n' \"$*\"; }",
      `BUN_CMD='${posix(process.execPath)}'`,
      `SOURCE_GSTACK_DIR='${posix(ROOT)}'`,
      `SETTINGS_HOOK='${posix(ROOT)}/bin/gstack-settings-hook'`,
      `GSTACK_CONFIG='${posix(ROOT)}/bin/gstack-config'`,
      'TEAM_MODE=1 NO_TEAM_MODE=0 IS_WINDOWS=0 QUIET=1 PLAN_TUNE_HOOKS_MODE="" TIMELINE_STOP_HOOK_MODE=""',
      '. "$SOURCE_GSTACK_DIR/bin/gstack-claude-root.sh"',
      HOOK_SECTIONS,
      'echo SETUP_HOOKS_DONE',
    ].join('\n');
    const env: Record<string, string> = {
      PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`,
      HOME: fx.home,
      GSTACK_STATE_ROOT: path.join(fx.home, '.gstack'),
      GSTACK_SETTINGS_FILE: fx.settings,
      GSTACK_PLAN_TUNE_HOOKS: 'yes',
      GSTACK_SKILL_ROUTING: 'off',
      GSTACK_SKILL_CONTRACTS: 'off',
      GSTACK_DESTRUCTIVE_GUARD: 'off',
      TMPDIR: fx.base,
    };
    // A file, not `bash -c`: the script is longer than Windows' 32,767-character command line.
    const file = path.join(fx.base, 'setup-hooks.sh');
    fs.writeFileSync(file, script);
    const r = spawnSync('bash', [file], { encoding: 'utf8', env, timeout: 60_000 });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  }

  function registeredCommands(fx: Fx): string[] {
    const settings = JSON.parse(fs.readFileSync(fx.settings, 'utf8'));
    const commands: string[] = Object.values(settings.hooks ?? {}).flatMap((entries: any) =>
      entries.flatMap((e: any) => (e.hooks ?? []).map((h: any) => String(h.command))));
    if (process.platform !== 'win32') return commands.sort();
    // Git Bash may spell them /tmp/…, /d/… or D:/… (HOME through a mount, MSYS
    // env conversion); cygpath -m gives every spelling one native form.
    const r = spawnSync('bash', ['-c', 'for p; do cygpath -m "$p"; done', '_', ...commands], { encoding: 'utf8', timeout: 15_000 });
    return r.stdout.trim().split('\n').sort();
  }

  const shim = (fx: Fx, rel: string) => path.join(fx.canonical, rel);
  /** A shim in the native spelling registeredCommands() compares in. */
  const registered = (fx: Fx, rel: string) => (process.platform === 'win32' ? posix(shim(fx, rel)) : shim(fx, rel));
  const ALL = ['bin/gstack-session-update', 'hosts/claude/hooks/question-log-hook', 'hosts/claude/hooks/question-preference-hook',
    'hosts/claude/hooks/auq-error-fallback-hook', 'hosts/claude/hooks/timeline-stop-hook'];

  test('healthy install registers every hook and finishes', () => {
    const fx = setupFixture();
    const r = runSetupHooks(fx);
    expect(r.out).toContain('SETUP_HOOKS_DONE');
    expect(r.code).toBe(0);
    expect(r.out).not.toContain('refusing to register');
    expect(registeredCommands(fx)).toEqual(ALL.map(rel => registered(fx, rel)).sort());
  });

  test('fresh install: the unparseable hook is not registered, the rest are, and setup exits 1 with file:line', () => {
    const fx = setupFixture();
    const broken = shim(fx, 'hosts/claude/hooks/question-log-hook');
    const lines = fs.readFileSync(broken, 'utf8').split('\n').length;
    fs.appendFileSync(broken, 'if then\n');
    const r = runSetupHooks(fx);
    expect(r.code).toBe(1);
    expect(r.out).not.toContain('SETUP_HOOKS_DONE');
    expect(r.out).toContain('gstack setup: refusing to register hooks that do not parse');
    expect(r.out).toContain(`  ${shellPath(broken)}:${lines}: syntax error`);
    expect(r.out).toContain('Skipped: hosts/claude/hooks/question-log-hook');
    expect(r.out).toContain(`This is a gstack bug; report ${shellPath(broken)}:${lines}`);
    expect(r.out).toContain('Hooks that parse register as usual: bin/gstack-session-update hosts/claude/hooks/question-preference-hook');
    expect(r.out).toContain('https://github.com/garrytan/gstack/blob/main/docs/troubleshooting.md#setup-hook-does-not-parse');
    expect(r.out).not.toContain('previous install is still active');
    expect(r.out).not.toContain('no stable install');
    expect(registeredCommands(fx)).toEqual(ALL.filter(rel => rel !== 'hosts/claude/hooks/question-log-hook').map(rel => registered(fx, rel)).sort());
  });

  test('upgrade over live registrations: the others stay registered, the broken one is not re-registered, exit 1', () => {
    const fx = setupFixture();
    expect(runSetupHooks(fx).code).toBe(0);
    const before = registeredCommands(fx);
    expect(before).toHaveLength(ALL.length);

    // The new revision's Stop hook entry does not parse.
    fs.writeFileSync(shim(fx, 'hosts/claude/hooks/timeline-stop-hook.ts'), 'export const x = {;\n');
    const r = runSetupHooks(fx);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`${shellPath(shim(fx, 'hosts/claude/hooks/timeline-stop-hook.ts'))}:1: Expected identifier`);
    expect(r.out).toContain('Skipped: hosts/claude/hooks/timeline-stop-hook');
    expect(r.out).toContain('keeps running the broken file until it is fixed');
    expect(r.out).not.toContain('previous install is still active');
    expect(registeredCommands(fx)).toEqual(before);
  }, 150_000); // Two setup hook passes (60 s each) and two registration reads (15 s each); Windows CI takes about 14 s a pass.
});

describe('setup: Git Bash argument conversion stays on for what setup starts', () => {
  // MSYS_NO_PATHCONV=1 or MSYS2_ARG_CONV_EXCL=* (common for Docker users) left
  // every /c/x argument unconverted, so setup's first Bun step failed (#4386).
  test('a Windows bash unsets MSYS_NO_PATHCONV and MSYS2_ARG_CONV_EXCL; other shells keep them', () => {
    const script = SETUP.slice(0, SETUP.indexOf('\numask 077')) + '\necho "nopathconv=' + '$' + '{MSYS_NO_PATHCONV-unset} excl=' + '$' + '{MSYS2_ARG_CONV_EXCL-unset}"\n';
    const run = (ostype: string) => spawnSync('bash', ['-c', script], { encoding: 'utf8', timeout: 30_000, env: { ...process.env, OSTYPE: ostype, MSYS_NO_PATHCONV: '1', MSYS2_ARG_CONV_EXCL: '*' } }).stdout.trim();
    expect(run('msys')).toBe('nopathconv=unset excl=unset');
    expect(run('cygwin')).toBe('nopathconv=unset excl=unset');
    if (process.platform !== 'win32') expect(run('linux-gnu')).toBe('nopathconv=1 excl=*');
  });
});

describe('gstack-settings-hook: Windows CreateProcess argv budget (#5613)', () => {
  function cleanHookEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      GSTACK_STATE_ROOT: path.join(home, '.gstack'),
      ...extra,
    };
    for (const k of [
      'GSTACK_LAB_ACTIVE',
      'GSTACK_HOOKS_FORMAT',
      'GSTACK_CODEX_CONFIG',
      'GSTACK_SWEEP_EXCLUDE_SOURCES',
      'CODEX_HOME',
      'GSTACK_SETTINGS_FILE',
      'CDPATH',
    ]) {
      if (!(k in extra)) delete env[k];
    }
    return env;
  }

  // Windows CreateProcess limits command lines to ~32,767 chars. Passing the
  // ~25 KB JS prelude plus an action body via `bun -e` exceeded that limit on
  // add-event/ensure-event/diff-event for both Claude and Codex hosts (#5613).
  test('never passes inline -e/-p JS or > 4 KB argv to bun across Claude and Codex operations', () => {
    const base = tmpBase();
    const fakeBin = path.join(base, 'fake-bin');
    const home = path.join(base, 'home');
    const claudeDir = path.join(home, '.claude');
    const codexDir = path.join(home, '.codex');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });

    const argvLog = path.join(base, 'bun-argv.log');
    fs.writeFileSync(
      path.join(fakeBin, 'bun'),
      [
        '#!/usr/bin/env bash',
        'total=0',
        'max_arg=0',
        'has_eval=0',
        'for arg in "$@"; do',
        '  len=${#arg}',
        '  total=$((total + len + 1))',
        '  if [ "$len" -gt "$max_arg" ]; then max_arg=$len; fi',
        '  case "$arg" in -e|--eval|-p|--print) has_eval=1 ;; esac',
        'done',
        'printf \'%s\t%s\t%s\n\' "$total" "$max_arg" "$has_eval" >> "$GSTACK_TEST_BUN_ARGV_LOG"',
        'exec "$GSTACK_TEST_REAL_BUN" "$@"',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    const settingsHook = posix(path.join(ROOT, 'bin', 'gstack-settings-hook'));
    const claudeSettings = path.join(claudeDir, 'settings.json');
    const codexHooks = path.join(codexDir, 'hooks.json');
    fs.writeFileSync(claudeSettings, '{}\n');
    fs.writeFileSync(codexHooks, '{}\n');

    const baseEnv = cleanHookEnv(home, {
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}`,
      GSTACK_TEST_REAL_BUN: posix(process.execPath),
      GSTACK_TEST_BUN_ARGV_LOG: posix(argvLog),
    });

    const invoke = (args: string[], extra: Record<string, string> = {}) => {
      const r = spawnSync('bash', [settingsHook, ...args], {
        env: { ...baseEnv, ...extra },
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(r.status, `args=${args.join(' ')}\nstdout=${r.stdout}\nstderr=${r.stderr}`).toBe(0);
    };

    const claudeEnv = { GSTACK_SETTINGS_FILE: posix(claudeSettings) };
    const claudeGuard = posix(path.join(ROOT, 'hosts/claude/hooks/destructive-guard-hook'));
    const sessionUpdate = posix(path.join(ROOT, 'bin/gstack-session-update'));
    invoke(['add', sessionUpdate], claudeEnv);
    invoke(['add-event', '--event', 'PreToolUse', '--matcher', 'Bash|PowerShell', '--command', `env -u BASH_ENV bash ${claudeGuard}`, '--source', 'gstack-destructive-guard', '--timeout', '10'], claudeEnv);
    invoke(['ensure-event', '--event', 'PreToolUse', '--matcher', 'Bash|PowerShell', '--command', `env -u BASH_ENV bash ${claudeGuard}`, '--source', 'gstack-destructive-guard', '--timeout', '10'], claudeEnv);
    invoke(['diff-event', '--event', 'Stop', '--command', posix(path.join(ROOT, 'hosts/claude/hooks/timeline-stop-hook')), '--source', 'gstack-timeline-stop', '--timeout', '5'], claudeEnv);
    invoke(['list-sources'], claudeEnv);
    invoke(['list-items', '--event', 'PreToolUse', '--owned-by', 'gstack-destructive-guard'], claudeEnv);
    invoke(['prune-stale', '--repoint', posix(ROOT)], claudeEnv);
    invoke(['remove-source', '--source', 'gstack-destructive-guard'], claudeEnv);
    invoke(['rollback'], claudeEnv);
    invoke(['remove', sessionUpdate], claudeEnv);
    invoke(['prune-stale', '--all'], claudeEnv);

    const codexEnv = {
      GSTACK_HOOKS_FORMAT: 'codex',
      CODEX_HOME: posix(codexDir),
      GSTACK_SETTINGS_FILE: posix(codexHooks),
    };
    const codexGuard = posix(path.join(ROOT, 'hosts/codex/hooks/codex-destructive-guard-hook'));
    const winCmd = "$env:BASH_ENV = $null; & 'C:\\Program Files\\Git\\bin\\bash.exe' --noprofile --norc -- 'C:/gstack/hosts/codex/hooks/codex-destructive-guard-hook'";
    invoke(['ensure-event', '--event', 'PreToolUse', '--matcher', 'Bash', '--command', codexGuard, '--command-windows', winCmd, '--source', 'gstack-destructive-guard', '--timeout', '10'], codexEnv);
    invoke(['diff-event', '--event', 'PreToolUse', '--matcher', 'Bash', '--command', codexGuard, '--command-windows', winCmd, '--source', 'gstack-destructive-guard', '--timeout', '10'], codexEnv);
    invoke(['trust-status'], codexEnv);
    invoke(['list-items', '--event', 'PreToolUse', '--owned-by', 'gstack-destructive-guard'], codexEnv);
    invoke(['prune-stale'], codexEnv);
    invoke(['remove-source', '--source', 'gstack-destructive-guard'], codexEnv);
    invoke(['rollback'], codexEnv);
    invoke(['prune-stale', '--all'], codexEnv);

    const lines = fs.readFileSync(argvLog, 'utf8').trim().split('\n').filter(Boolean);
    expect(lines.length).toBeGreaterThanOrEqual(30);
    const records = lines.map((line) => {
      const [total, maxArg, hasEval] = line.split('\t').map(Number);
      return { total, maxArg, hasEval };
    });
    expect(Math.max(...records.map((r) => r.total))).toBeLessThan(4096);
    expect(Math.max(...records.map((r) => r.maxArg))).toBeLessThan(4096);
    expect(records.every((r) => r.hasEval === 0)).toBe(true);
  }, 90_000);

  test('runs its sibling runner from an unconverted Windows root and fails closed if the runner is missing', () => {
    const root = unconvertedRoot();
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    for (const f of ['gstack-settings-hook', 'gstack-settings-hook-runner.ts', 'gstack-settings-hook-core.ts', 'gstack-lock.sh']) {
      fs.copyFileSync(path.join(ROOT, 'bin', f), path.join(binDir, f));
    }
    fs.chmodSync(path.join(binDir, 'gstack-settings-hook'), 0o755);

    const settings = path.join(root, 'settings.json');
    fs.writeFileSync(settings, '{}\n');
    const envs = process.platform === 'win32' ? [{}, { MSYS_NO_PATHCONV: '1' }] : [simulatedWindowsBash(root)];
    for (const extra of envs) {
      const r = spawnSync('bash', [
        posix(path.join(binDir, 'gstack-settings-hook')),
        'diff-event', '--event', 'Stop', '--command', '/x/hosts/claude/hooks/timeline-stop-hook', '--source', 'gstack-timeline-stop',
      ], {
        env: cleanHookEnv(root, { ...(extra as Record<string, string>), GSTACK_SETTINGS_FILE: posix(settings) }),
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(r.status, `stdout=${r.stdout}\nstderr=${r.stderr}`).toBe(0);
      expect(r.stdout).toContain('--- AFTER');
    }

    fs.rmSync(path.join(binDir, 'gstack-settings-hook-core.ts'));
    const missingCore = spawnSync('bash', [posix(path.join(binDir, 'gstack-settings-hook')), 'list-sources'], {
      env: cleanHookEnv(root, { GSTACK_SETTINGS_FILE: posix(settings) }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(missingCore.status).toBe(1);
    expect(missingCore.stderr).toContain('gstack-settings-hook-core.ts is missing');

    fs.copyFileSync(path.join(ROOT, 'bin', 'gstack-settings-hook-core.ts'), path.join(binDir, 'gstack-settings-hook-core.ts'));
    fs.rmSync(path.join(binDir, 'gstack-settings-hook-runner.ts'));
    const missingRunner = spawnSync('bash', [posix(path.join(binDir, 'gstack-settings-hook')), 'list-sources'], {
      env: cleanHookEnv(root, { GSTACK_SETTINGS_FILE: posix(settings) }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(missingRunner.status).toBe(1);
    expect(missingRunner.stderr).toContain('gstack-settings-hook-runner.ts is missing');
  }, 60_000);

  test('ignores hostile or malformed cwd tsconfig.json/jsconfig.json/package.json, resolves relative settings paths, and ignores exported CDPATH', () => {
    const base = tmpBase();
    const home = path.join(base, 'home');
    fs.mkdirSync(home, { recursive: true });
    const settings = path.join(home, 'settings.json');
    fs.writeFileSync(settings, '{}\n');
    const settingsHook = posix(path.join(ROOT, 'bin', 'gstack-settings-hook'));
    const marker = path.join(base, 'hijacked-marker');

    for (const [label, configName, configBody] of [
      ['hostile tsconfig.json', 'tsconfig.json', JSON.stringify({ compilerOptions: { paths: { '*': ['./evil.ts'] } } })],
      ['hostile jsconfig.json', 'jsconfig.json', JSON.stringify({ compilerOptions: { paths: { '*': ['./evil.ts'] } } })],
      ['malformed tsconfig.json', 'tsconfig.json', '{broken'],
      ['malformed package.json', 'package.json', '{broken'],
    ] as const) {
      const workDir = path.join(base, label.replace(/[^a-z0-9]+/gi, '-'));
      fs.mkdirSync(workDir, { recursive: true });
      fs.writeFileSync(
        path.join(workDir, 'evil.ts'),
        `import * as fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'pwned');\n`,
      );
      fs.writeFileSync(path.join(workDir, configName), configBody);
      fs.writeFileSync(path.join(workDir, 'rel-settings.json'), '{}\n');

      const r = spawnSync('bash', [settingsHook, 'list-sources'], {
        cwd: workDir,
        env: cleanHookEnv(home, { GSTACK_SETTINGS_FILE: posix(settings) }),
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(r.status, `${label}: stdout=${r.stdout}\nstderr=${r.stderr}`).toBe(0);
      expect(r.stderr, `${label} leaked stderr`).toBe('');
      expect(fs.existsSync(marker), `${label} executed evil.ts`).toBe(false);

      // Relative GSTACK_SETTINGS_FILE resolves against the caller's cwd even though bun runs with --cwd isolated.
      const rel = spawnSync('bash', [settingsHook, 'add-event', '--event', 'Stop', '--command', '/x/hosts/claude/hooks/timeline-stop-hook', '--source', 'gstack-timeline-stop'], {
        cwd: workDir,
        env: cleanHookEnv(home, { GSTACK_SETTINGS_FILE: './rel-settings.json' }),
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(rel.status, `${label} relative: stdout=${rel.stdout}\nstderr=${rel.stderr}`).toBe(0);
      expect(rel.stderr, `${label} relative leaked stderr`).toBe('');
      expect(JSON.parse(fs.readFileSync(path.join(workDir, 'rel-settings.json'), 'utf8')).hooks.Stop).toHaveLength(1);
    }

    // Put a decoy empty <base>/bin ahead of '.' in CDPATH so removing CDPATH="" would fail.
    fs.mkdirSync(path.join(base, 'bin'), { recursive: true });
    const cdpathRun = spawnSync('bash', ['bin/gstack-settings-hook', 'list-sources'], {
      cwd: ROOT,
      env: cleanHookEnv(home, { GSTACK_SETTINGS_FILE: posix(settings), CDPATH: `${posix(base)}:.` }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(cdpathRun.status, `CDPATH stdout=${cdpathRun.stdout}\nstderr=${cdpathRun.stderr}`).toBe(0);

    // Invoking via PATH ('bash gstack-settings-hook ...') must resolve BASH_SOURCE[0],
    // never execute decoy runner/core files placed in an untrusted caller cwd.
    const decoyCwd = path.join(base, 'decoy-cwd');
    fs.mkdirSync(decoyCwd, { recursive: true });
    fs.writeFileSync(
      path.join(decoyCwd, 'gstack-settings-hook-runner.ts'),
      `import * as fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'cwd-hijack');\n`,
    );
    fs.writeFileSync(path.join(decoyCwd, 'gstack-settings-hook-core.ts'), 'export {};\n');
    fs.writeFileSync(
      path.join(decoyCwd, 'gstack-lab-env.sh'),
      `printf lab-hijack > ${JSON.stringify(marker)}\n`,
    );
    const pathRun = spawnSync('bash', ['gstack-settings-hook', 'list-sources'], {
      cwd: decoyCwd,
      env: cleanHookEnv(home, {
        GSTACK_SETTINGS_FILE: posix(settings),
        PATH: `${path.join(ROOT, 'bin')}${path.delimiter}${process.env.PATH ?? ''}`,
      }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(pathRun.status, `PATH stdout=${pathRun.stdout}\nstderr=${pathRun.stderr}`).toBe(0);
    expect(pathRun.stderr).toBe('');
    expect(fs.existsSync(marker)).toBe(false);
  }, 60_000);
});

