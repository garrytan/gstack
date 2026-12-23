/**
 * #5507: MAKE-PDF SETUP must verify that the selected executable actually
 * launches via `--version`, not just that its execute bit is set.
 *
 * A bun-shebang script or wrapper with `chmod +x` used to print MAKE_PDF_READY
 * even when `bun` was missing on PATH, then fail on `generate`. A standalone
 * compiled binary must still report MAKE_PDF_READY without `bun` on PATH, while
 * broken wrappers, missing interpreters, SIGKILLed binaries, and non-zero
 * `--version` exits must report MAKE_PDF_NOT_AVAILABLE with actionable guidance.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runGeneration } from '../scripts/gen-skill-docs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-make-pdf-probe-'));
const out = path.join(tmp, 'render');
const HOSTS = [
  { name: 'claude', file: () => path.join(out, 'make-pdf', 'SKILL.md'), root: '.claude/skills/gstack', strictUnset: false },
  { name: 'codex', file: () => path.join(out, '.agents', 'skills', 'gstack-make-pdf', 'SKILL.md'), root: '.codex/skills/gstack', strictUnset: true },
] as const;

function fenceAfter(file: string, heading: string): string {
  const text = fs.readFileSync(file, 'utf8');
  const idx = text.indexOf(heading);
  if (idx < 0) throw new Error(`heading not found: ${heading}`);
  const match = text.slice(idx).match(/```bash\n([\s\S]*?)\n```/);
  if (!match) throw new Error(`no bash fence after ${heading}`);
  return match[1];
}

function resolveTool(tool: string): string | null {
  const r = spawnSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf8', timeout: 5_000 });
  const found = r.stdout.trim();
  return r.status === 0 && found ? found : null;
}

/** Build a hermetic PATH directory with selected system tools and NO `bun`. */
function makeBinDir(name: string, tools: string[]): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const tool of tools) {
    const found = resolveTool(tool);
    if (found) {
      const target = path.join(dir, tool);
      if (!fs.existsSync(target)) fs.symlinkSync(found, target);
    }
  }
  return dir;
}

let noBunPath: string;
let perlOnlyPath: string;
let bashBin: string;

interface World {
  home: string;
  install: string;
  pdf: string;
  cwd: string;
}

function world(root: string, content: string | null, opts: { mode?: number; dirSuffix?: string; isDirectory?: boolean } = {}): World {
  const home = fs.mkdtempSync(path.join(tmp, opts.dirSuffix ? `home ${opts.dirSuffix}-` : 'home-'));
  const install = path.join(home, root);
  for (const dir of ['bin', 'lib', 'make-pdf/dist']) fs.mkdirSync(path.join(install, dir), { recursive: true });
  const pdf = path.join(install, 'make-pdf/dist/pdf');
  if (opts.isDirectory) {
    fs.mkdirSync(pdf, { recursive: true });
  } else if (content !== null) {
    fs.writeFileSync(pdf, content, { mode: opts.mode ?? 0o755 });
  }
  const cwd = fs.mkdtempSync(path.join(tmp, 'cwd-'));
  return { home, install, pdf, cwd };
}

function runPreflight(
  script: string,
  w: World,
  opts: { strictUnset?: boolean; PATH?: string; extraEnv?: Record<string, string> } = {},
) {
  const envArgs = [
    '-i',
    `HOME=${w.home}`,
    `PATH=${opts.PATH ?? noBunPath}`,
    ...Object.entries(opts.extraEnv ?? {}).map(([k, v]) => `${k}=${v}`),
  ];
  const flags = opts.strictUnset ? '-uc' : '-c';
  return spawnSync(resolveTool('env') ?? '/usr/bin/env', [...envArgs, bashBin, flags, script], {
    cwd: w.cwd,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

beforeAll(async () => {
  bashBin = resolveTool('bash') ?? '/bin/bash';
  // Deliberately omits `bun` so bun-shebang scripts fail to launch while
  // standalone binaries (or POSIX /bin/sh stubs) succeed without bun.
  noBunPath = makeBinDir('no-bun-bin', ['bash', 'sh', 'env', 'git', 'timeout', 'gtimeout', 'perl']);
  perlOnlyPath = makeBinDir('perl-only-bin', ['bash', 'sh', 'env', 'git', 'perl']);

  const r = await runGeneration({ host: 'all', outputRoot: out });
  if (r.exitCode !== 0) {
    throw new Error(r.diagnostics.filter(d => d.kind === 'error').map(d => d.message).join('\n'));
  }
});

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe.skipIf(process.platform === 'win32')('#5507: MAKE_PDF_READY requires a launchable binary', () => {
  for (const host of HOSTS) {
    const setup = () => fenceAfter(host.file(), '## MAKE-PDF SETUP');

    test(`${host.name}: bun-shebang script fails preflight cleanly when bun is missing on PATH`, () => {
      const w = world(host.root, '#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null\nconsole.log("1.0.0");\n');
      const r = runPreflight(setup(), w, { strictUnset: host.strictUnset });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).not.toContain('MAKE_PDF_READY');
      expect(r.stdout).toContain('MAKE_PDF_NOT_AVAILABLE:');
      expect(r.stdout).toContain(w.pdf);
      expect(r.stdout).toContain('exit 127');
      expect(r.stdout).toContain('PATH');
      expect(r.stdout).toContain('./setup');
    });

    test(`${host.name}: shell wrapper calling bun fails preflight cleanly when bun is missing on PATH`, () => {
      const w = world(host.root, '#!/bin/sh\nexec bun make-pdf/src/cli.ts "$@"\n');
      const r = runPreflight(setup(), w, { strictUnset: host.strictUnset });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).not.toContain('MAKE_PDF_READY');
      expect(r.stdout).toContain('MAKE_PDF_NOT_AVAILABLE:');
      expect(r.stdout).toContain('exit 127');
    });

    test(`${host.name}: standalone executable answering --version reports MAKE_PDF_READY without bun on PATH`, () => {
      const w = world(host.root, '#!/bin/sh\n[ "$1" = "--version" ] && echo "1.113.0.0" && exit 0\nexit 1\n', { dirSuffix: 'with spaces' });
      const r = runPreflight(setup(), w, { strictUnset: host.strictUnset });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout.trim()).toBe(`MAKE_PDF_READY: ${w.pdf}`);
      expect(r.stdout).not.toContain('MAKE_PDF_NOT_AVAILABLE');
      expect(r.stdout).not.toContain('1.113.0.0');
    });

    test(`${host.name}: MAKE_PDF_BIN pointing to an unlaunchable bun-shebang script fails preflight`, () => {
      const w = world(host.root, '#!/bin/sh\n[ "$1" = "--version" ] && echo "1.113.0.0" && exit 0\nexit 1\n');
      const brokenDev = path.join(w.home, 'dev script', 'pdf');
      fs.mkdirSync(path.dirname(brokenDev), { recursive: true });
      fs.writeFileSync(brokenDev, '#!/usr/bin/env bun\nconsole.log("dev");\n', { mode: 0o755 });
      const r = runPreflight(setup(), w, { strictUnset: host.strictUnset, extraEnv: { MAKE_PDF_BIN: brokenDev } });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).not.toContain('MAKE_PDF_READY');
      expect(r.stdout).toContain('MAKE_PDF_NOT_AVAILABLE:');
      expect(r.stdout).toContain(brokenDev);
      expect(r.stdout).toContain('exit 127');
    });

    test(`${host.name}: missing binary, non-executable file, and directory report MAKE_PDF_NOT_AVAILABLE`, () => {
      const missing = world(host.root, null);
      const rMissing = runPreflight(setup(), missing, { strictUnset: host.strictUnset });
      expect(rMissing.stdout).not.toContain('MAKE_PDF_READY');
      expect(rMissing.stdout).toContain('MAKE_PDF_NOT_AVAILABLE');

      const nonExec = world(host.root, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
      const rNonExec = runPreflight(setup(), nonExec, { strictUnset: host.strictUnset });
      expect(rNonExec.stdout).not.toContain('MAKE_PDF_READY');
      expect(rNonExec.stdout).toContain('MAKE_PDF_NOT_AVAILABLE');

      const asDir = world(host.root, null, { isDirectory: true });
      const rDir = runPreflight(setup(), asDir, { strictUnset: host.strictUnset });
      expect(rDir.stdout).not.toContain('MAKE_PDF_READY');
      expect(rDir.stdout).toContain('MAKE_PDF_NOT_AVAILABLE');
    });

    test(`${host.name}: bun-shebang script succeeds when bun is on PATH and fails once bun is removed from PATH`, () => {
      const w = world(host.root, '#!/usr/bin/env bun\nconsole.log("1.113.0.0");\n');
      const fakeBunDir = path.join(w.home, 'fake-bun');
      fs.mkdirSync(fakeBunDir, { recursive: true });
      fs.writeFileSync(path.join(fakeBunDir, 'bun'), '#!/bin/sh\necho "1.113.0.0"\n', { mode: 0o755 });
      const withBun = runPreflight(setup(), w, { strictUnset: host.strictUnset, PATH: `${fakeBunDir}:${noBunPath}` });
      expect(withBun.status, withBun.stderr).toBe(0);
      expect(withBun.stdout.trim()).toBe(`MAKE_PDF_READY: ${w.pdf}`);

      // Immediately removing bun from PATH must fail (no stale ready cache).
      const withoutBun = runPreflight(setup(), w, { strictUnset: host.strictUnset });
      expect(withoutBun.status, withoutBun.stderr).toBe(0);
      expect(withoutBun.stdout).not.toContain('MAKE_PDF_READY');
      expect(withoutBun.stdout).toContain('MAKE_PDF_NOT_AVAILABLE:');
      expect(withoutBun.stdout).toContain('exit 127');
    });

    test(`${host.name}: blocked (126), SIGKILLed (137), and non-zero exiting binaries report actionable MAKE_PDF_NOT_AVAILABLE`, () => {
      const blocked = world(host.root, '#!/bin/sh\necho "Permission denied" >&2\nexit 126\n');
      const rBlocked = runPreflight(setup(), blocked, { strictUnset: host.strictUnset });
      expect(rBlocked.stdout).not.toContain('MAKE_PDF_READY');
      expect(rBlocked.stdout).toContain('MAKE_PDF_NOT_AVAILABLE:');
      expect(rBlocked.stdout).toContain('exit 126');
      expect(rBlocked.stdout).toContain('Permission denied');

      const killed = world(host.root, '#!/bin/sh\nkill -9 $$\n');
      const rKilled = runPreflight(setup(), killed, { strictUnset: host.strictUnset });
      expect(rKilled.stdout).not.toContain('MAKE_PDF_READY');
      expect(rKilled.stdout).toContain('MAKE_PDF_NOT_AVAILABLE:');
      expect(rKilled.stdout).toContain('exited 137');

      const broken = world(host.root, '#!/bin/sh\necho "corrupt binary" >&2\nexit 2\n');
      const rBroken = runPreflight(setup(), broken, { strictUnset: host.strictUnset });
      expect(rBroken.stdout).not.toContain('MAKE_PDF_READY');
      expect(rBroken.stdout).toContain('MAKE_PDF_NOT_AVAILABLE:');
      expect(rBroken.stdout).toContain('exited 2');
      expect(rBroken.stdout).toContain('corrupt binary');
    });
  }

  test('perl-only fallback (no timeout/gtimeout) catches missing shebang interpreter and still accepts working standalone binary', () => {
    const setup = fenceAfter(HOSTS[0].file(), '## MAKE-PDF SETUP');
    const badInterp = world(HOSTS[0].root, '#!/no/such/bun\nconsole.log("x");\n');
    const rBad = runPreflight(setup, badInterp, { PATH: perlOnlyPath });
    expect(rBad.status, rBad.stderr).toBe(0);
    expect(rBad.stdout).not.toContain('MAKE_PDF_READY');
    expect(rBad.stdout).toContain('MAKE_PDF_NOT_AVAILABLE:');
    expect(rBad.stdout).toContain('exit 127');

    const ok = world(HOSTS[0].root, '#!/bin/sh\n[ "$1" = "--version" ] && echo "1.113.0.0" && exit 0\nexit 1\n');
    const rOk = runPreflight(setup, ok, { PATH: perlOnlyPath });
    expect(rOk.status, rOk.stderr).toBe(0);
    expect(rOk.stdout.trim()).toBe(`MAKE_PDF_READY: ${ok.pdf}`);
  });

  test('minimal PATH without timeout/gtimeout/perl still launches a working standalone binary', () => {
    const setup = fenceAfter(HOSTS[0].file(), '## MAKE-PDF SETUP');
    const ok = world(HOSTS[0].root, '#!/bin/sh\n[ "$1" = "--version" ] && echo "1.113.0.0" && exit 0\nexit 1\n');
    const r = runPreflight(setup, ok, { PATH: '' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe(`MAKE_PDF_READY: ${ok.pdf}`);
  });

  test('timeout exit code (124) reports timed out MAKE_PDF_NOT_AVAILABLE', () => {
    const setup = fenceAfter(HOSTS[0].file(), '## MAKE-PDF SETUP');
    const w = world(HOSTS[0].root, '#!/bin/sh\nexit 0\n');
    const fakeTimeoutDir = path.join(w.home, 'fake-timeout-bin');
    fs.mkdirSync(fakeTimeoutDir, { recursive: true });
    fs.writeFileSync(path.join(fakeTimeoutDir, 'timeout'), '#!/bin/sh\nexit 124\n', { mode: 0o755 });
    const r = runPreflight(setup, w, { PATH: `${fakeTimeoutDir}:${perlOnlyPath}` });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain('MAKE_PDF_READY');
    expect(r.stdout).toContain('MAKE_PDF_NOT_AVAILABLE:');
    expect(r.stdout).toContain('timed out after 10s');
  });
});
