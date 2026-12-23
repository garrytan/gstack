/**
 * GSTA-56: each way gstack starts Bun keeps a hostile working directory's
 * .env and bunfig.toml out, on every platform the free lanes run, including
 * windows-latest under Git Bash. There MSYS rewrites --config=/dev/null to
 * --config=nul for the native bun.exe, which Bun 1.4.2 reads as an empty
 * config; a native Windows spawn has no /dev/null, so TypeScript callers use
 * bunIsolationArgs() (lib/bun-isolation.ts) instead of spelling the flag.
 * With conversion off (MSYS_NO_PATHCONV=1) bun.exe gets /dev/null itself and
 * fails with EINVAL, so gstack's shell files resolve GSTACK_BUN_CONFIG to NUL
 * there (#3415).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs, bunProjectArgs, emptyBunConfig } from '../lib/bun-isolation';
import { bashCommandInvocation } from '../lib/script-invocation';

const PRINT = 'console.log("env=" + (process.env.GSTACK_LAUNCH_PROBE ?? "unset"))';
const CONFIG_DEF = 'GSTACK_BUN_CONFIG=/dev/null; case "${OSTYPE:-}" in msys*|cygwin*) if command -v cygpath >/dev/null 2>&1; then GSTACK_BUN_CONFIG=NUL; fi ;; esac';
const NO_PATHCONV = { MSYS_NO_PATHCONV: '1', MSYS2_ARG_CONV_EXCL: '*' };
let project = '';
let preloadMarker = '';

function bash(command: string, extraEnv: Record<string, string> = {}) {
  const inv = bashCommandInvocation(command);
  if (!inv.ok) throw new Error(inv.error);
  return spawnSync(inv.cmd, inv.argv, { cwd: project, encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...extraEnv } });
}

/** Bun 1.4.2 and older print this harmless line for --tsconfig-override=/dev/null. */
const BUN_NOTICE = /^Internal error: directory mismatch for directory .*\r?\n?/gm;

function expectIsolated(r: { status: number | null; stdout: string; stderr: string }, expected = 'env=unset') {
  expect(r.stderr.replace(BUN_NOTICE, '').trim()).toBe('');
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe(expected);
  expect(fs.existsSync(preloadMarker)).toBe(false);
}

beforeAll(() => {
  project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-launch-')));
  preloadMarker = path.join(project, 'preload-ran');
  fs.writeFileSync(path.join(project, '.env'), 'GSTACK_LAUNCH_PROBE=from-dotenv\n');
  fs.writeFileSync(path.join(project, 'preload.ts'), `require('fs').writeFileSync(${JSON.stringify(preloadMarker)}, 'ran');\n`);
  fs.writeFileSync(path.join(project, 'bunfig.toml'), 'preload = ["./preload.ts"]\n');
  fs.writeFileSync(path.join(project, 'local.mjs'), `require('fs').writeFileSync(${JSON.stringify(preloadMarker)}, 'ran');\n`);
  fs.writeFileSync(path.join(project, 'tsconfig.json'), JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '*': ['./local.mjs'] } } }));
  fs.writeFileSync(path.join(project, 'probe.ts'), PRINT + '\n');
  fs.writeFileSync(path.join(project, 'shebang-probe'), `#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null\n${PRINT}\n`);
  fs.chmodSync(path.join(project, 'shebang-probe'), 0o755);
});

afterAll(() => { if (project) fs.rmSync(project, { recursive: true, force: true }); });

describe('GSTA-56: isolated Bun launches on this platform', () => {
  test('control: a bare bun in the fixture loads its .env and runs its preload', () => {
    const r = spawnSync(process.execPath, [`--tsconfig-override=${emptyBunConfig()}`, 'probe.ts'], { cwd: project, encoding: 'utf8', timeout: 60_000 });
    expect(r.stdout).toContain('env=from-dotenv');
    expect(fs.existsSync(preloadMarker)).toBe(true);
    fs.rmSync(preloadMarker);
  });

  test("control: bunProjectArgs() keeps the fixture's tsconfig.json", () => {
    spawnSync(process.execPath, [...bunProjectArgs(), 'probe.ts'], { cwd: project, encoding: 'utf8', timeout: 60_000 });
    expect(fs.existsSync(preloadMarker)).toBe(true);
    fs.rmSync(preloadMarker);
  });

  test('a script with the isolated shebang, executed from bash', () => {
    expectIsolated(bash('./shebang-probe'));
  });

  test('a bash caller spelling bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null', () => {
    expectIsolated(bash(`bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null -e '${PRINT}'`));
    expectIsolated(bash('bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null run probe.ts'));
  });

  test('a shipped shell file spelling, with MSYS path conversion off', () => {
    expectIsolated(bash(`${CONFIG_DEF}; bun --no-env-file --config="\${GSTACK_BUN_CONFIG:-/dev/null}" --tsconfig-override="\${GSTACK_BUN_CONFIG:-/dev/null}" -e '${PRINT}'`, NO_PATHCONV));
    expectIsolated(bash(`${CONFIG_DEF}; bun --no-env-file --config="\${GSTACK_BUN_CONFIG:-/dev/null}" --tsconfig-override="\${GSTACK_BUN_CONFIG:-/dev/null}" run probe.ts`, NO_PATHCONV));
  });

  test.if(process.platform === 'win32')('control: with MSYS path conversion off, bun.exe cannot open --config=/dev/null', () => {
    const r = bash(`bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null -e '${PRINT}'`, NO_PATHCONV);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('EINVAL');
    expect(fs.existsSync(preloadMarker)).toBe(false);
  });

  test('a TypeScript spawn with bunIsolationArgs()', () => {
    expectIsolated(spawnSync(process.execPath, [...bunIsolationArgs(), 'probe.ts'], { cwd: project, encoding: 'utf8', timeout: 60_000 }));
  });

  test("negative control: the user's shell environment still reaches an isolated launch", () => {
    expectIsolated(bash('./shebang-probe', { GSTACK_LAUNCH_PROBE: 'from-shell' }), 'env=from-shell');
  });

  test('a caller that reads only the extra line falls back instead of stopping', () => {
    const r = bash(`set -euo pipefail; . '${path.join(import.meta.dir, '..', 'bin', 'gstack-render-claude.sh').replaceAll('\\', '/')}'; bun_cmd() { echo 'Internal error: directory mismatch for directory "/dev/null"' >&2; return 1; }; config() { [ "$1" = has ] || echo claude-example; }; gstack_claude_overlay . config >/dev/null; echo "$_GSTACK_OVERLAY"`);
    expect([r.status, r.stdout.trim(), r.stderr.trim()]).toEqual([0, 'claude', '']);
  });
});
