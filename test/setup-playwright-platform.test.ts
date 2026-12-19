import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runBashScript } from './helpers/bash-script';

const ROOT = resolve(import.meta.dir, '..');
const source = readFileSync(join(ROOT, 'setup'), 'utf8');
const owned: string[] = [];
afterEach(() => { for (const dir of owned.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function temp() { const dir = mkdtempSync(join(tmpdir(), 'gstack-pw-platform-')); owned.push(dir); return dir; }
function slice(start: string, end: string) {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error('setup anchors missing');
  return source.slice(a, b);
}
function fn(name: string) { return slice(`${name}() {`, '\n}\n') + '\n}'; }

function platform(id: string, version: string, cpu: string, wholeBlock = false) {
  const dir = temp();
  const osRelease = join(dir, 'os-release');
  writeFileSync(osRelease, `ID=${id}\nVERSION_ID="${version}"\n`);
  const converted = process.platform === 'win32'
    ? spawnSync('bash', ['-c', 'cygpath -u "$1"', '_', osRelease], { encoding: 'utf8', timeout: 10_000 })
    : null;
  if (converted && converted.status !== 0) throw new Error(`Cannot resolve Bash fixture path: ${converted.stderr}`);
  const selector = slice("# 2. Ensure Playwright's Chromium is available", wholeBlock ? '# 2b. Ensure a color-emoji font' : '# Chromium is BEST-EFFORT')
    .replaceAll('/etc/os-release', JSON.stringify(converted ? converted.stdout.trim() : osRelease));
  return runBashScript([
    'set -e', `uname() { echo ${JSON.stringify(cpu)}; }`,
    `SOURCE_GSTACK_DIR=${JSON.stringify(dir)}`, `TMPDIR=${JSON.stringify(dir)}`, 'IS_WINDOWS=0',
    'ensure_playwright_browser() { echo PROBED; return 0; }',
    'bunx() { echo INSTALL_ATTEMPTED; return 0; }',
    selector,
    'printf "OVERRIDE=%s\\nUNSUPPORTED=%s\\nREASON=%s\\n" "$_PLAYWRIGHT_PLATFORM_OVERRIDE" "${_PLAYWRIGHT_UNSUPPORTED_ARCH:-}" "${_PW_FAIL_REASON:-}"',
  ].join('\n'), { env: { PATH: process.env.PATH, HOME: dir }, timeout: 10_000 });
}

describe('Ubuntu fallback retains CPU architecture', () => {
  for (const [cpu, expected] of [['x86_64', 'x64'], ['aarch64', 'arm64'], ['arm64', 'arm64']]) {
    test(`${cpu} selects the matching real Playwright artifact`, () => {
      const result = platform('ubuntu', '26.04', cpu!);
      expect(result.status, result.stderr).toBe(0);
      const override = result.stdout.match(/^OVERRIDE=(.*)$/m)![1]!;
      expect(override).toBe(`ubuntu24.04-${expected}`);
      const dryRun = spawnSync(process.execPath, [join(ROOT, 'node_modules/playwright/cli.js'), 'install', '--dry-run', 'chromium'], {
        cwd: ROOT, env: { PATH: process.env.PATH, HOME: temp(), PLAYWRIGHT_HOST_PLATFORM_OVERRIDE: override }, encoding: 'utf8', timeout: 20_000,
      });
      expect(dryRun.status, dryRun.stderr).toBe(0);
      expect(dryRun.stdout).toContain(expected === 'arm64' ? 'chrome-linux-arm64.zip' : 'chrome-linux64.zip');
      expect(dryRun.stdout).not.toContain(expected === 'arm64' ? 'chrome-linux64.zip' : 'chrome-linux-arm64.zip');
    }, 30_000);
  }
  for (const cpu of ['riscv64', 'i686', 'unknown']) test(`${cpu} reports unsupported instead of installing x64`, () => {
    const result = platform('ubuntu', '26.04', cpu, true);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('OVERRIDE=\n');
    expect(result.stdout).toContain(`UNSUPPORTED=${cpu}\n`);
    expect(result.stdout).toContain('REASON=unsupported-platform\n');
    expect(result.stdout).not.toContain('INSTALL_ATTEMPTED');
    expect(result.stderr).toContain(cpu);
  });
  for (const [id, version] of [['ubuntu', '24.04'], ['debian', '13']]) test(`${id} ${version} keeps native detection`, () => {
    const result = platform(id!, version!, 'aarch64');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('OVERRIDE=\nUNSUPPORTED=\nREASON=\n');
  });
});

describe('actual setup launch probe diagnostics', () => {
  for (const error of ['', 'spawn chromium ENOEXEC: wrong executable architecture', 'Missing shared library: libexample.so']) {
    test(error || 'successful launch is silent', () => {
      const dir = temp();
      mkdirSync(join(dir, 'node_modules/playwright'), { recursive: true });
      writeFileSync(join(dir, 'node_modules/playwright/index.js'), `module.exports = { chromium: { launch: async () => { ${error ? `throw new Error(${JSON.stringify(error)})` : 'return { close: async () => {} }'} } } };\n`);
      const result = runBashScript([
        'set -e', `SOURCE_GSTACK_DIR=${JSON.stringify(dir)}`, 'IS_WINDOWS=0',
        fn('_kill_tree'), fn('_wait_with_deadline'), fn('ensure_playwright_browser'),
        'ensure_playwright_browser',
      ].join('\n'), { env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir }, timeout: 10_000 });
      expect(result.status).toBe(error ? 1 : 0);
      expect(result.stdout).toBe('');
      if (error) expect(result.stderr).toContain(error);
      else expect(result.stderr).toBe('');
    });
  }

  test('probe honors GSTACK_CHROMIUM_NO_SANDBOX=1 strictly as opt-in and verifies launch -> navigate -> close stages (Node and Bun-only)', () => {
    const dir = temp();
    const record = join(dir, 'launch-opts.json');
    mkdirSync(join(dir, 'node_modules/playwright'), { recursive: true });
    writeFileSync(join(dir, 'node_modules/playwright/index.js'), [
      'const fs = require("fs");',
      'module.exports = { chromium: { launch: async (opts) => {',
      '  fs.writeFileSync(' + JSON.stringify(record) + ', JSON.stringify(opts ?? {}));',
      '  if (process.env.MOCK_FAIL_STAGE === "launch") throw new Error("mock launch boom");',
      '  return {',
      '    newPage: async () => ({',
      '      setContent: async () => { if (process.env.MOCK_FAIL_STAGE === "navigate") throw new Error("mock nav boom"); },',
      '      textContent: async () => "ok",',
      '    }),',
      '    close: async () => { if (process.env.MOCK_FAIL_STAGE === "close") throw new Error("mock close boom"); },',
      '  };',
      '} } };',
    ].join('\n'));

    const runProbe = (extraEnv: Record<string, string | undefined>) => {
      const env: Record<string, string | undefined> = { ...process.env, HOME: dir, TMPDIR: dir, ...extraEnv };
      for (const k of ['CI', 'CONTAINER', 'GSTACK_CHROMIUM_NO_SANDBOX', 'MOCK_FAIL_STAGE']) {
        if (!(k in extraEnv)) delete env[k];
      }
      return runBashScript([
        'set +e', 'SOURCE_GSTACK_DIR=' + JSON.stringify(dir), 'IS_WINDOWS=0',
        fn('_kill_tree'), fn('_wait_with_deadline'), fn('ensure_playwright_browser'),
        'ensure_playwright_browser; rc=$?',
        'printf "RC=%s\\nSTAGE=%s\\n" "$rc" "${_PW_PROBE_STAGE:-}"',
      ].join('\n'), { env: env as Record<string, string>, timeout: 10_000 });
    };

    const optIn = runProbe({ GSTACK_CHROMIUM_NO_SANDBOX: '1' });
    expect(optIn.status).toBe(0);
    expect(optIn.stdout).toBe('RC=0\nSTAGE=ok\n');
    expect(JSON.parse(readFileSync(record, 'utf8')).chromiumSandbox).toBe(false);

    const fsMod = require('node:fs');
    const nonRootHost = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0 && !fsMod.existsSync('/.dockerenv');
    if (nonRootHost) {
      for (const v of [undefined, '0']) {
        const res = runProbe(v === undefined ? {} : { GSTACK_CHROMIUM_NO_SANDBOX: v });
        expect(res.stdout).toBe('RC=0\nSTAGE=ok\n');
        expect(JSON.parse(readFileSync(record, 'utf8')).chromiumSandbox).toBe(true);
      }
    }

    for (const stage of ['launch', 'navigate', 'close']) {
      const r = runProbe({ GSTACK_CHROMIUM_NO_SANDBOX: '1', MOCK_FAIL_STAGE: stage });
      expect(r.stdout).toBe('RC=1\nSTAGE=' + stage + '\n');
      expect(r.stderr).toContain('mock ' + (stage === 'navigate' ? 'nav' : stage) + ' boom');
    }

    if (process.platform !== 'win32') {
      const bunOnlyBin = join(dir, 'bun-only-bin');
      mkdirSync(bunOnlyBin, { recursive: true });
      fsMod.symlinkSync(process.execPath, join(bunOnlyBin, 'bun'));
      for (const name of ['bash', 'mktemp', 'cat', 'head', 'rm', 'sleep', 'kill', 'ps', 'pgrep']) {
        const found = (spawnSync('which', [name], { encoding: 'utf8', timeout: 5_000 }).stdout ?? '').trim();
        if (found) fsMod.symlinkSync(found, join(bunOnlyBin, name));
      }
      const bunOnly = runProbe({ PATH: bunOnlyBin, GSTACK_CHROMIUM_NO_SANDBOX: '1' });
      expect(bunOnly.stdout).toBe('RC=0\nSTAGE=ok\n');
      const bunOpts = JSON.parse(readFileSync(record, 'utf8'));
      expect(bunOpts.chromiumSandbox).toBe(false);
      expect(bunOpts.handleSIGTERM).toBe(false);
      expect(bunOpts.executablePath).toBeUndefined();
    }

    const customChromium = join(dir, 'custom-chromium');
    const customBin = runProbe({ GSTACK_CHROMIUM_PATH: customChromium });
    expect(customBin.stdout).toBe('RC=0\nSTAGE=ok\n');
    const customOpts = JSON.parse(readFileSync(record, 'utf8'));
    expect(customOpts.executablePath.replace(/\\/g, '/')).toBe(customChromium.replace(/\\/g, '/'));
    expect(customOpts.handleSIGTERM).toBe(false);

    // Fail-closed: if launch() returns an unsettled promise and the event loop drains,
    // ensure_playwright_browser must return non-zero (not 0).
    writeFileSync(join(dir, 'node_modules', 'playwright', 'index.js'),
      'module.exports = { chromium: { launch: () => new Promise(() => {}) } };\n');
    const unsettled = runProbe({});
    expect(unsettled.stdout).not.toContain('RC=0\n');
    expect(unsettled.stdout).toContain('STAGE=launch\n');

    // End-to-end probe -> classifier with a real ELF under a space-bearing HOME and multi-flag <launching> line:
    // stderr & recovery hint redact $HOME -> ~, while _PW_PROBE_ERR stays raw so ldd/ELF inspection succeeds!
    const syntheticHome = join(dir, 'fake home dir');
    const elfUnderHome = join(syntheticHome, '.cache', 'ms-playwright', 'chromium', 'chrome');
    mkdirSync(join(syntheticHome, '.cache', 'ms-playwright', 'chromium'), { recursive: true });
    const interpBuf = Buffer.from('/nonexistent/ld-linux-x86-64.so.2\0', 'utf8');
    const elfBuf = Buffer.alloc(128 + interpBuf.length);
    elfBuf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0], 0);
    elfBuf.writeUInt16LE(2, 16); elfBuf.writeUInt16LE(62, 18); elfBuf.writeUInt32LE(1, 20);
    elfBuf.writeBigUInt64LE(64n, 32);
    elfBuf.writeUInt16LE(64, 52); elfBuf.writeUInt16LE(56, 54); elfBuf.writeUInt16LE(1, 56);
    elfBuf.writeUInt32LE(3, 64);
    elfBuf.writeBigUInt64LE(128n, 72);
    elfBuf.writeBigUInt64LE(BigInt(interpBuf.length), 96);
    interpBuf.copy(elfBuf, 128);
    writeFileSync(elfUnderHome, elfBuf, { mode: 0o755 });
    const syntheticHomePosix = syntheticHome.replace(/\\/g, '/');
    const elfUnderHomePosix = elfUnderHome.replace(/\\/g, '/');
    const fakeOsRoot = join(dir, 'os-root');
    mkdirSync(join(fakeOsRoot, 'etc'), { recursive: true });
    writeFileSync(join(fakeOsRoot, 'etc', 'os-release'), 'ID=debian\nVERSION_ID="13"\n');
    const classifierHelpers = slice('_pw_linux_distro_family() {', '_pw_record_probe_failure() {');
    writeFileSync(join(dir, 'node_modules', 'playwright', 'index.js'),
      'module.exports = { chromium: { launch: async () => { throw new Error(' + JSON.stringify('<launching> ' + elfUnderHomePosix + ' --disable-field-trial-config --no-sandbox --headless\n[pid=9] <process did exit: exitCode=127>') + '); } } };\n');
    const probeAndClassify = runBashScript([
      'set +e',
      'IS_WINDOWS=0',
      'uname() { echo Linux; }',
      'ldd() { return 1; }',
      'SOURCE_GSTACK_DIR=' + JSON.stringify(dir),
      fn('_kill_tree'),
      fn('_wait_with_deadline'),
      fn('ensure_playwright_browser'),
      classifierHelpers,
      'ensure_playwright_browser; rc=$?',
      'libs="$(_pw_detect_missing_libs "$_PW_PROBE_ERR" || true)"',
      'SOURCE_GSTACK_DIR="$HOME/gstack-checkout"; hint="$(_pw_missing_libs_hint)"',
      'printf "RC=%s\nLIBS=%s\nHINT=%s\n" "$rc" "$libs" "$hint"',
    ].join('\n'), { env: { ...process.env, HOME: syntheticHome, TMPDIR: dir, GSTACK_OS_RELEASE_ROOT: fakeOsRoot.replace(/\\/g, '/') }, timeout: 10_000 });
    expect(probeAndClassify.stderr).toContain('~/.cache/ms-playwright/chromium/chrome');
    expect(probeAndClassify.stderr).not.toContain(syntheticHomePosix);
    expect(probeAndClassify.stdout).toContain('LIBS=missing ELF dynamic linker: /nonexistent/ld-linux-x86-64.so.2 (musl incompatible)');
    expect(probeAndClassify.stdout).toContain('HINT=Install Linux browser dependencies (Debian/Ubuntu): cd ~/gstack-checkout && bun x playwright install-deps chromium && ./setup');
    expect(probeAndClassify.stdout).not.toContain(syntheticHomePosix);
  }, 15_000);
});
