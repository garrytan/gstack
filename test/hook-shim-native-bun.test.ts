/**
 * Windows hook latency: `npm i -g bun` puts a sh wrapper named `bun` on PATH
 * that runs dirname, sed, uname and cygpath before it execs
 * node_modules/bun/bin/bun.exe. Claude Code runs a hook shim on every prompt
 * (skill-route) and every Bash call (destructive-guard), and on a busy Windows
 * box each of those extra processes costs ~200 ms: skill-route-hook took
 * 2-4 s and hit its 5 s UserPromptSubmit timeout, so its output was discarded.
 *
 * Each bash hook shim now puts that bun.exe's directory first on PATH under
 * msys/cygwin (NATIVE_BUN, right after CONFIG_DEF), so `bun` and `exec bun`
 * start the native binary. The line uses only builtins (hash, BASH_CMDS, [),
 * so it adds no process of its own, and it changes nothing when Bun is
 * already native, missing, or the shell is not msys/cygwin.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const IS_WINDOWS = process.platform === 'win32';
/** NATIVE_BUN reads BASH_CMDS (Bash 4+). Every msys/cygwin bash is 4+; macOS's bundled /bin/bash is 3.2, where the shim never takes this branch, so the simulations need a Bash 4+ to mean anything. */
const BASH_MAJOR = Number(spawnSync('bash', ['-c', 'printf %s "${BASH_VERSINFO[0]}"'], { encoding: 'utf8', timeout: 10_000 }).stdout) || 0;
const CONFIG_DEF = 'GSTACK_BUN_CONFIG=/dev/null; case "${OSTYPE:-}" in msys*|cygwin*) if command -v cygpath >/dev/null 2>&1; then GSTACK_BUN_CONFIG=NUL; fi ;; esac';
const NATIVE_BUN = 'case "${OSTYPE:-}" in msys*|cygwin*) if hash bun 2>/dev/null && [ -f "${BASH_CMDS[bun]%/*}/node_modules/bun/bin/bun.exe" ]; then PATH="${BASH_CMDS[bun]%/*}/node_modules/bun/bin:$PATH"; fi ;; esac';

const SHIMS = spawnSync('git', ['ls-files', '-z', 'hosts/*/hooks/*', 'plan-ceo-review/bin/*'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 })
  .stdout.split('\0').filter(Boolean)
  .filter(f => fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n').some(l => l === CONFIG_DEF));

/**
 * Runs NATIVE_BUN in a bash whose PATH is only a fixture directory (plus the
 * shell's own /usr/bin for mkdir and printf), and prints PATH afterwards.
 * layout: 'npm' = a sh `bun` beside node_modules/bun/bin/bun.exe, 'native' = a
 * `bun` with no node_modules beside it, 'none' = no bun at all.
 */
function runLine(ostype: string, layout: 'npm' | 'native' | 'none', prelude = '') {
  const script = [
    'set -e',
    'd="$(mktemp -d)"',
    `case ${layout} in`,
    '  npm) mkdir -p "$d/npm/node_modules/bun/bin"; printf "#!/bin/sh\\nexit 0\\n" > "$d/npm/bun"; chmod +x "$d/npm/bun"; : > "$d/npm/node_modules/bun/bin/bun.exe"; chmod +x "$d/npm/node_modules/bun/bin/bun.exe" ;;',
    '  native) mkdir -p "$d/npm"; printf "#!/bin/sh\\nexit 0\\n" > "$d/npm/bun"; chmod +x "$d/npm/bun" ;;',
    '  none) mkdir -p "$d/npm" ;;',
    'esac',
    'PATH="$d/npm:/usr/bin:/bin"; hash -r',
    `OSTYPE=${ostype}`,
    prelude,
    'eval "$NATIVE_BUN"',
    'printf "%s\\n%s\\n" "$d" "$PATH"',
    'rm -rf "$d"',
  ].join('\n');
  const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', timeout: 15_000, env: { ...process.env, NATIVE_BUN } });
  const [dir = '', after = ''] = r.stdout.trim().split('\n');
  return { status: r.status, stderr: r.stderr, dir, after };
}

describe('hook shims start a native Bun under msys/cygwin', () => {
  test('every bash hook shim carries NATIVE_BUN right after CONFIG_DEF', () => {
    expect(SHIMS.length).toBeGreaterThanOrEqual(16);
    const missing = SHIMS.filter(f => {
      const lines = fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n');
      const at = lines.indexOf(CONFIG_DEF);
      return lines.slice(at + 1, at + 3).every(l => l !== NATIVE_BUN);
    });
    expect(missing).toEqual([]);
  });

  test('setup registers Claude skill routing with a 10 s timeout (Bun start counts against it)', () => {
    const setup = fs.readFileSync(path.join(ROOT, 'setup'), 'utf8');
    expect(setup).toContain('  "$SKILL_ROUTE_HOOK" gstack-skill-route 10 \\\n');
  });

  test('every shim still parses', () => {
    for (const f of SHIMS) expect({ f, status: spawnSync('bash', ['-n', path.join(ROOT, f)], { timeout: 10_000 }).status }).toEqual({ f, status: 0 });
  });

  for (const ostype of ['msys', 'cygwin']) {
    test.if(BASH_MAJOR >= 4)(`${ostype}: an npm-installed bun puts node_modules/bun/bin first on PATH`, () => {
      const r = runLine(ostype, 'npm');
      expect(r.status).toBe(0);
      expect(r.after).toBe(`${r.dir}/npm/node_modules/bun/bin:${r.dir}/npm:/usr/bin:/bin`);
    });
  }

  test('msys: a bun with no npm layout beside it leaves PATH alone', () => {
    const r = runLine('msys', 'native');
    expect(r.status).toBe(0);
    expect(r.after).toBe(`${r.dir}/npm:/usr/bin:/bin`);
  });

  test('msys: no bun on PATH leaves PATH alone, prints nothing and survives set -e', () => {
    const r = runLine('msys', 'none');
    expect(r.status).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.after).toBe(`${r.dir}/npm:/usr/bin:/bin`);
  });

  test('no BASH_CMDS (Bash 3.2, macOS /bin/bash): leaves PATH alone and prints nothing, even with OSTYPE=msys and the npm layout', () => {
    const r = runLine('msys', 'npm', 'unset BASH_CMDS');
    expect(r.status).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.after).toBe(`${r.dir}/npm:/usr/bin:/bin`);
  });

  test('linux/darwin: the npm layout is ignored outside msys/cygwin', () => {
    for (const ostype of ['linux-gnu', 'darwin23']) {
      const r = runLine(ostype, 'npm');
      expect(r.status).toBe(0);
      expect(r.after).toBe(`${r.dir}/npm:/usr/bin:/bin`);
    }
  });

  test.if(IS_WINDOWS)('Windows: `bun` then resolves to the bun.exe, not the sh wrapper', () => {
    const script = [
      'd="$(mktemp -d)"; mkdir -p "$d/npm/node_modules/bun/bin"',
      'printf "#!/bin/sh\\necho wrapper\\n" > "$d/npm/bun"; chmod +x "$d/npm/bun"',
      'cp "$(command -v cmd.exe 2>/dev/null || command -v bash)" "$d/npm/node_modules/bun/bin/bun.exe"',
      'PATH="$d/npm:/usr/bin:/bin"; hash -r',
      'eval "$NATIVE_BUN"',
      'command -v bun; rm -rf "$d"',
    ].join('\n');
    const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', timeout: 15_000, env: { ...process.env, NATIVE_BUN } });
    expect(r.stdout.trim()).toMatch(/\/npm\/node_modules\/bun\/bin\/bun(\.exe)?$/);
  });
});
