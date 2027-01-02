/**
 * setup: Chromium bootstrap is best-effort and bounded (#1900, #1901, #1902,
 * #913, #2233).
 *
 * Before: `set -e` plus a bare `bunx playwright install chromium` (and an
 * explicit `exit 1` after the post-install probe) sat in section "# 2", ahead
 * of "# 4. Install for Claude". An offline, proxied, or AppArmor-restricted
 * box ended with ZERO skills registered, and a wedged download hung setup
 * forever. Now every failure records a reason code in _PW_FAIL_REASON, the
 * install is deadline-bounded, lock contention is a reason (not a fatal), and
 * skill registration always runs.
 *
 * Two layers, following test/setup-emoji-font.test.ts's convention:
 *   1. static invariants over the anchor-sliced block (line-number agnostic);
 *   2. an integration harness that executes the REAL block with stubbed
 *      probe/installer so the exit path and reason codes are exercised.
 */
import { describe, test, expect } from 'bun:test';
import { spawnSync } from 'child_process';
import { runBashScript } from './helpers/bash-script';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const ROOT = path.resolve(import.meta.dir, '..');
const SETUP_SRC = fs.readFileSync(path.join(ROOT, 'setup'), 'utf-8');

const BLOCK_START = "# 2. Ensure Playwright's Chromium is available";
const BLOCK_END = '# 2b. Ensure a color-emoji font';

function slice(startAnchor: string, endAnchor: string): string {
  const start = SETUP_SRC.indexOf(startAnchor);
  const end = SETUP_SRC.indexOf(endAnchor, start);
  if (start < 0 || end < 0) throw new Error(`anchor not found: ${startAnchor} .. ${endAnchor}`);
  return SETUP_SRC.slice(start, end);
}

function extractFn(name: string): string {
  const start = SETUP_SRC.indexOf(`${name}() {`);
  const end = SETUP_SRC.indexOf('\n}\n', start);
  if (start < 0 || end < 0) throw new Error(`function not found: ${name}`);
  return SETUP_SRC.slice(start, end + 2);
}

const block = slice(BLOCK_START, BLOCK_END);
const codeLines = block.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');

describe('setup: Chromium bootstrap static invariants', () => {
  test('no exit inside the bootstrap block (skills must always register)', () => {
    // The only `exit` allowed is inside the INT/TERM trap string (Ctrl-C must
    // still terminate setup after killing the installer); a bare statement is not.
    const statements = codeLines.split('\n').filter((l) => !/^\s*trap /.test(l)).join('\n');
    expect(statements).not.toMatch(/\bexit 1\b/);
    expect(statements).not.toMatch(/\bexit\b/);
    expect(codeLines).toMatch(/trap '_kill_tree "\$_PW_PID".*exit 130' INT TERM/);
    expect(codeLines).toContain('trap - INT TERM');
  });

  test('every failure arm records a reason code', () => {
    for (const code of [
      'skipped', 'chromium-install', 'chromium-install-timeout', 'chromium-install-locked',
      'windows-no-node', 'windows-node-modules',
      'post-install-missing-libs', 'post-install-sandbox',
      'post-install-navigate', 'post-install-close', 'post-install-launch',
    ]) {
      expect(codeLines).toContain(`_pw_fail ${code} `);
    }
  });

  test('the download is deadline-bounded through the shared helper and env knob', () => {
    expect(codeLines).toContain('_wait_with_deadline "$_PW_PID" "$_PW_INSTALL_TIMEOUT"');
    expect(codeLines).toContain('GSTACK_PLAYWRIGHT_INSTALL_TIMEOUT');
    // Non-numeric and 0 fall back to the default instead of breaking arithmetic
    // or killing the install on the first poll.
    expect(codeLines).toMatch(/case "\$_PW_INSTALL_TIMEOUT" in ''\|\*\[!0-9\]\*\)/);
    expect(codeLines).toContain('_PW_INSTALL_TIMEOUT=$((10#$_PW_INSTALL_TIMEOUT))');
    expect(codeLines).toContain('[ "$_PW_INSTALL_TIMEOUT" -gt 0 ] || _PW_INSTALL_TIMEOUT=600');
    expect(codeLines).toContain('[ "${#_PW_INSTALL_TIMEOUT}" -le 9 ] || _PW_INSTALL_TIMEOUT=600');
  });

  test('lock contention is a reason code, not a fatal', () => {
    expect(codeLines).toContain('_pw_fail chromium-install-locked');
    expect(block).toContain('GSTACK_SKIP_PLAYWRIGHT');
  });

  test('the lock EXIT trap still chains cleanup_copied_bun and is restored', () => {
    expect(codeLines).toContain("trap 'rm -rf \"$_PW_LOCK\" 2>/dev/null || true; cleanup_copied_bun' EXIT");
    expect(codeLines).toContain('trap cleanup_copied_bun EXIT');
  });

  test('the daemon font refresh is skipped when Chromium is unavailable', () => {
    const emoji = slice(BLOCK_END, '# 3. Ensure ~/.gstack global state directory exists');
    expect(emoji).toContain('elif [ -z "$_PW_FAIL_REASON" ]; then');
    expect(emoji).toContain('refresh_browse_daemon_for_fonts');
  });

  test('the final summary names the affected skills and the reason', () => {
    const tail = SETUP_SRC.slice(SETUP_SRC.indexOf('Chromium bootstrap summary'));
    expect(tail).toContain('Browser unavailable');
    for (const skill of ['/canary', '/browse', 'make-pdf', '/pair-agent']) {
      expect(tail).toContain(skill);
    }
    expect(tail).toContain('$_PW_FAIL_REASON');
    expect(tail).toContain('GSTACK_PLAYWRIGHT_INSTALL_TIMEOUT=1800');
    expect(tail).toContain('GSTACK_CHROMIUM_NO_SANDBOX=1');
  });
});

/**
 * Integration harness: the real block + the real deadline helpers, with the
 * probe and installer stubbed. The installer runs through setup's `bun_cmd`,
 * a shell function, so the block's subshell inherits the stub. Emits
 * REASON=... and REACHED_END=1 so the test can prove setup continued past
 * the block.
 */
function runBlock(opts: {
  probe: 'ok' | 'fail' | 'fail-then-ok';  // fail-then-ok = fresh install: probe fails, install runs, probe passes
  bunx?: string;            // body of the bun_cmd stub (the installer); omitted = setup's real bun_cmd runs $BUN_CMD
  bunCmd?: string;          // BUN_CMD for the real bun_cmd (default: bun)
  env?: Record<string, string>;
  preLockPid?: string;      // pre-create the install lock held by this pid
  preLockNoPidAgeMin?: number; // pre-create a lock dir with NO pid file, this many minutes old
  preLockAgeMin?: number;   // with preLockPid: age the lock dir this many minutes
  markKill?: boolean;       // record _kill_tree invocations to $MARK
  isWindows?: '0' | '1';
  prelude?: string;         // extra shell lines (node/npm stubs) injected before the block
  platformOverride?: string; // value for _PLAYWRIGHT_PLATFORM_OVERRIDE (Ubuntu 26.04 path)
}): { stdout: string; stderr: string; status: number; elapsedMs: number; tmp: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-pw-block-'));
  const mark = path.join(tmp, 'mark');
  const killTree = opts.markKill
    ? extractFn('_kill_tree').replace('_kill_tree() {', '_kill_tree_orig() {') +
      `\n_kill_tree() { echo killed >> "${mark}"; _kill_tree_orig "$1"; }\n`
    : extractFn('_kill_tree');
  if (opts.preLockPid) {
    const lock = path.join(tmp, 'gstack-playwright-install.lock');
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, 'pid'), opts.preLockPid);
    if (opts.preLockAgeMin !== undefined) {
      const t = new Date(Date.now() - opts.preLockAgeMin * 60_000);
      fs.utimesSync(lock, t, t);
    }
  }
  if (opts.preLockNoPidAgeMin !== undefined) {
    const lock = path.join(tmp, 'gstack-playwright-install.lock');
    fs.mkdirSync(lock);
    const t = new Date(Date.now() - opts.preLockNoPidAgeMin * 60_000);
    fs.utimesSync(lock, t, t);
  }
  const probeFn = opts.probe === 'fail-then-ok'
    ? 'ensure_playwright_browser() { if [ -f "$MARK.probed" ]; then return 0; fi; : > "$MARK.probed"; return 1; }'
    : `ensure_playwright_browser() { ${opts.probe === 'ok' ? 'return 0' : 'return 1'}; }`;
  const script = [
    'set -e',
    `IS_WINDOWS=${opts.isWindows ?? '0'}`,
    `SOURCE_GSTACK_DIR="${tmp}"`,
    `TMPDIR="${tmp}"`,
    `MARK="${mark}"`,
    `_PLAYWRIGHT_PLATFORM_OVERRIDE="${opts.platformOverride ?? ''}"`,
    // EXIT-trap witness: the block chains its lock trap onto cleanup_copied_bun
    // and must leave cleanup_copied_bun installed when it is done.
    'cleanup_copied_bun() { echo cleanup >> "$MARK.exit"; }',
    'trap cleanup_copied_bun EXIT',
    '_clear_playwright_quarantine() { :; }',
    // setup sources the shared lock helper near its top; the block takes its lock with it.
    `. '${path.join(ROOT, 'bin', 'gstack-lock.sh')}'`,
    probeFn,
    opts.prelude ?? '',
    `BUN_CMD='${opts.bunCmd ?? 'bun'}'`,
    opts.bunx === undefined
      ? extractFn('bun_cmd')
      : `bun_cmd() { echo "bun-x-called args=$* override=${'$'}{PLAYWRIGHT_HOST_PLATFORM_OVERRIDE:-unset}" >> "$MARK"; ${opts.bunx}; }`,
    killTree,
    extractFn('_wait_with_deadline'),
    // The block opens with the /etc/os-release probe that RESETS the override
    // variable; a test that injects an override must start after that probe.
    opts.platformOverride !== undefined ? slice('# Chromium is BEST-EFFORT', BLOCK_END) : block,
    'echo "REASON=$_PW_FAIL_REASON"',
    'echo "REACHED_END=1"',
  ].join('\n');
  const scriptPath = path.join(tmp, 'block.sh');
  fs.writeFileSync(scriptPath, script);
  const t0 = Date.now();
  const r = spawnSync('bash', [scriptPath], {
    encoding: 'utf-8',
    timeout: 60_000,
    env: { PATH: process.env.PATH ?? '', HOME: tmp, ...(opts.env ?? {}) },
  });
  return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', status: r.status ?? -1, elapsedMs: Date.now() - t0, tmp };
}

/** Run the real fallback against a child that reports readiness over a pipe. */
function runKillTreeFallback(disappearingEntry = false): { status: number | null; stdout: string; stderr: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-killtree-'));
  try {
    const bin = path.join(tmp, 'bin');
    fs.mkdirSync(bin);
    for (const name of ['bash', 'sleep', 'awk', 'mkdir']) {
      const real = (spawnSync('which', [name], { encoding: 'utf-8', timeout: 10_000 }).stdout ?? '').trim();
      if (!real) throw new Error(`kill-tree fixture needs ${name}`);
      fs.symlinkSync(real, path.join(bin, name));
    }
    const procRoot = path.join(tmp, 'proc');
    if (disappearingEntry) {
      fs.mkdirSync(path.join(procRoot, '0'), { recursive: true });
      // Glob expansion still includes this symlink, but opening it fails just
      // like /proc/<pid>/stat when that process exits before the reader opens it.
      fs.symlinkSync(path.join(tmp, 'exited-process'), path.join(procRoot, '0', 'stat'));
    }
    const killTree = disappearingEntry
      ? extractFn('_kill_tree').replace('/proc/[0-9]*/stat', `"${procRoot}"/[0-9]*/stat`)
      : extractFn('_kill_tree');
    const script = [
      `export PATH="${bin}"`,
      'hash -r',
      'command -v pgrep >/dev/null 2>&1 && { echo "PGREP_PRESENT"; exit 1; }',
      killTree,
      // The intermediate shell reports the real grandchild PID after fork.
      // Both processes hold the output pipe open until they are terminated.
      'coproc TREE { sleep 30 & printf "%s\\n" "$!"; wait; }',
      'pid=$TREE_PID; child=',
      'trap \'kill -9 "${child:-}" "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true\' EXIT',
      'exec {reader}<&"${TREE[0]}"',
      'IFS= read -r -t 5 child <&"$reader" || { echo "CHILD_NOT_READY"; exit 1; }',
      '[[ "$child" =~ ^[1-9][0-9]*$ ]] || { echo "INVALID_CHILD_PID"; exit 1; }',
      'kill -0 "$child" 2>/dev/null || { echo "CHILD_EXITED_BEFORE_KILL"; exit 1; }',
      ...(disappearingEntry ? [
        `mkdir "${procRoot}/$child"`,
        'IFS= read -r stat_line < "/proc/$child/stat"',
        // Keep the real pid/ppid and remaining fields. A comm containing both
        // spaces and parentheses must not shift the parser's parent PID field.
        `printf '%s (fixture child ) with (parens)) %s\\n' "$child" "${'$'}{stat_line##*) }" > "${procRoot}/$child/stat"`,
      ] : []),
      '_kill_tree "$pid"',
      // EOF witnesses termination even if init has not yet reaped the child.
      // A missed descendant still holds the pipe, causing a bounded failure.
      'if IFS= read -r -t 5 remaining <&"$reader"; then echo "UNEXPECTED_CHILD_OUTPUT"; exit 1; else read_code=$?; fi',
      '[ "$read_code" -eq 1 ] || { echo "CHILD_ALIVE"; exit 1; }',
      'echo "CHILD_DEAD"',
    ].join('\n');
    const r = spawnSync('/bin/bash', ['-c', script], { encoding: 'utf-8', timeout: 20_000 });
    return { status: r.status, stdout: r.stdout ?? '', stderr: (r.stderr ?? '') + (r.error ? `\n${r.error.message}` : '') };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

describe('setup: Chromium bootstrap block executes best-effort', () => {
  test('probe ok: no reason recorded, no install attempted', () => {
    const r = runBlock({ probe: 'ok', bunx: 'exit 0' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REASON=\n');
    expect(r.stdout).toContain('REACHED_END=1');
    expect(fs.existsSync(path.join(r.tmp, 'mark'))).toBe(false);
  });

  test('on Windows an empty Playwright folder goes straight to the install; any Chromium in it, or a chosen one, is probed first', () => {
    const go = (folder: string | null, env: Record<string, string> = {}, isWindows: '0' | '1' = '1') => {
      const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-pw-appdata-'));
      try {
        if (folder !== null) fs.mkdirSync(path.join(appData, 'ms-playwright', folder), { recursive: true });
        const r = runBlock({ probe: 'ok', bunx: 'exit 0', isWindows, prelude: 'node() { :; }', env: { LOCALAPPDATA: appData, ...env } });
        const installed = fs.existsSync(path.join(r.tmp, 'mark'));
        fs.rmSync(r.tmp, { recursive: true, force: true });
        expect(r.stdout).toContain('REASON=\n');
        return installed;
      } finally {
        fs.rmSync(appData, { recursive: true, force: true });
      }
    };
    expect([go(null), go('.links'), go('ffmpeg-1011')]).toEqual([true, true, true]);
    expect([go('chromium-1255'), go('chromium_headless_shell-1255')]).toEqual([false, false]);
    expect([go(null, { GSTACK_CHROMIUM_PATH: '/x/chrome' }), go(null, { PLAYWRIGHT_BROWSERS_PATH: '/x' }), go(null, { LOCALAPPDATA: '' }), go(null, {}, '0')]).toEqual([false, false, false, false]);
  });

  test('install exits non-zero: reason chromium-install, setup continues (was: exit 1 before any skill registered)', () => {
    const r = runBlock({ probe: 'fail', bunx: 'exit 7' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REASON=chromium-install\n');
    expect(r.stdout).toContain('REACHED_END=1');
    expect(r.stderr).toContain('chromium-install');
    expect(r.stderr).toContain('exited 7');
  });

  test('install hangs: killed at the deadline with reason chromium-install-timeout, tree kill recorded', () => {
    const r = runBlock({
      probe: 'fail', bunx: 'sleep 30', markKill: true,
      env: { GSTACK_PLAYWRIGHT_INSTALL_TIMEOUT: '1' },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REASON=chromium-install-timeout\n');
    expect(r.stdout).toContain('REACHED_END=1');
    expect(r.elapsedMs).toBeLessThan(20_000);
    expect(fs.readFileSync(path.join(r.tmp, 'mark'), 'utf-8')).toContain('killed');
  }, 15_000);

  test('_wait_with_deadline returns a quickly exiting child\'s status without waiting out a whole second', () => {
    const t0 = Date.now();
    const r = runBashScript([
      extractFn('_kill_tree'), extractFn('_wait_with_deadline'),
      '(sleep 0.05; exit 3) &',
      '_wait_with_deadline $! 90 || echo "RC=$?"',
    ].join('\n'), { timeout: 10_000 });
    expect(r.stdout).toBe('RC=3\n');
    // gstack-timing-ok: a sub-second return is the contract; the old 1 s poll took 1,008 ms, this path takes ~0.2 s
    expect(Date.now() - t0).toBeLessThan(500);
  });

  test('non-numeric timeout knob falls back to the default instead of erroring', () => {
    const r = runBlock({ probe: 'fail', bunx: 'exit 3', env: { GSTACK_PLAYWRIGHT_INSTALL_TIMEOUT: 'soon' } });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REASON=chromium-install\n');
  });

  test('lock held by a live process: reason chromium-install-locked, setup continues (was: exit 1)', () => {
    const r = runBlock({ probe: 'fail', bunx: 'exit 0', preLockPid: String(process.pid) });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REASON=chromium-install-locked\n');
    expect(r.stdout).toContain('REACHED_END=1');
    // The installer must not have run under a foreign lock.
    expect(fs.existsSync(path.join(r.tmp, 'mark'))).toBe(false);
    // And the foreign lock is left for its owner.
    expect(fs.existsSync(path.join(r.tmp, 'gstack-playwright-install.lock'))).toBe(true);
  });

  test('stale lock (dead pid) is reclaimed and the install proceeds', () => {
    const r = runBlock({ probe: 'fail', bunx: 'exit 0', preLockPid: '4194305' /* above Linux's largest pid_max: never a live pid */ });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('reclaiming stale Chromium-install lock');
    expect(fs.readFileSync(path.join(r.tmp, 'mark'), 'utf-8')).toContain('bun-x-called');
  });

  test('a lock whose pid file is garbage (-1, abc, 0) is stale, not "locked": kill -0 -1 would signal everything and "succeed"', () => {
    for (const pid of ['-1', 'abc', '0']) {
      const r = runBlock({ probe: 'fail', bunx: 'exit 0', preLockPid: pid });
      expect(r.status).toBe(0);
      expect(fs.readFileSync(path.join(r.tmp, 'mark'), 'utf-8')).toContain('bun-x-called');
      expect(r.stdout).not.toContain('chromium-install-locked');
    }
  }, 15_000);

  test('a lock held by a LIVE pid but older than the install bound is reclaimed (holder past its deadline, or a recycled pid)', () => {
    const r = runBlock({ probe: 'fail', bunx: 'exit 0', preLockPid: String(process.pid), preLockAgeMin: 30, env: { GSTACK_PLAYWRIGHT_INSTALL_TIMEOUT: '60' } });
    expect(r.status).toBe(0);
    expect(fs.readFileSync(path.join(r.tmp, 'mark'), 'utf-8')).toContain('bun-x-called');
    expect(r.stdout).not.toContain('chromium-install-locked');
    expect(r.stderr).toContain('past the install bound');
  }, 15_000);

  test('a lock dir with NO pid file is reclaimed once older than the install bound, and honored while fresh', () => {
    const old = runBlock({ probe: 'fail', bunx: 'exit 0', preLockNoPidAgeMin: 30, env: { GSTACK_PLAYWRIGHT_INSTALL_TIMEOUT: '60' } });
    expect(old.status).toBe(0);
    expect(fs.readFileSync(path.join(old.tmp, 'mark'), 'utf-8')).toContain('bun-x-called');
    expect(old.stdout).not.toContain('chromium-install-locked');
    const fresh = runBlock({ probe: 'fail', bunx: 'exit 0', preLockNoPidAgeMin: 0, env: { GSTACK_PLAYWRIGHT_INSTALL_TIMEOUT: '600' } });
    expect(fresh.status).toBe(0);
    expect(fresh.stdout).toContain('REASON=chromium-install-locked\n');
  }, 15_000);

  test('_kill_tree without pgrep on PATH still kills the grandchild (walks /proc)', () => {
    if (!fs.existsSync('/proc')) return;
    const r = runKillTreeFallback();
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(r.stdout).toContain('CHILD_DEAD');
    expect(r.stdout).not.toContain('PGREP_PRESENT');
  }, 30_000);

  test('_kill_tree skips vanished /proc entries and parses a child comm with spaces and parentheses', () => {
    if (!fs.existsSync('/proc')) return;
    const r = runKillTreeFallback(true);
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(r.stdout).toContain('CHILD_DEAD');
    expect(r.stdout).not.toContain('PGREP_PRESENT');
  }, 30_000);

  test('install succeeds but the post-install probe fails generically: reason post-install-launch with NO unconditional AppArmor/sandbox hint', () => {
    const r = runBlock({ probe: 'fail', bunx: 'exit 0' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REASON=post-install-launch\n');
    expect(r.stderr).not.toContain('GSTACK_CHROMIUM_NO_SANDBOX=1');
    expect(r.stderr).not.toContain('AppArmor'); expect(r.stderr).not.toContain('Ubuntu');
  });

  test('GSTACK_SKIP_PLAYWRIGHT=1: reason skipped, installer never invoked (#913)', () => {
    const r = runBlock({ probe: 'fail', bunx: 'exit 0', env: { GSTACK_SKIP_PLAYWRIGHT: '1' } });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REASON=skipped\n');
    expect(fs.existsSync(path.join(r.tmp, 'mark'))).toBe(false);
  });
});

/** A PATH that carries the tools the block needs but NO node — `command -v`
 *  also finds shell functions, so hiding node from PATH is the only faithful
 *  way to stand in for a Windows box without Node.js. */
function pathWithoutNode(): { bin: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-nonode-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  for (const name of ['bash', 'mkdir', 'rm', 'sleep', 'cat', 'pgrep', 'grep', 'cut', 'tr', 'dirname', 'basename']) {
    const real = (spawnSync('which', [name], { encoding: 'utf-8', timeout: 10_000 }).stdout ?? '').trim();
    if (real) fs.symlinkSync(real, path.join(bin, name));
  }
  return { bin, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

describe('setup: Chromium bootstrap block — fresh install, lock hygiene, override, Windows arms', () => {
  /** A winget-shaped Bun (#3131): `bun` on PATH, no `bunx` anywhere on it. */
  function wingetBun(body: string): { dir: string; env: Record<string, string>; cleanup: () => void } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-winget-bun-'));
    fs.writeFileSync(path.join(dir, 'bun'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${dir}/calls"\n${body}\n`, { mode: 0o755 });
    const rest = (process.env.PATH ?? '').split(path.delimiter)
      .filter((d) => d && !fs.existsSync(path.join(d, 'bunx')) && !fs.existsSync(path.join(d, 'bunx.exe')));
    return { dir, env: { PATH: [dir, ...rest].join(path.delimiter) }, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
  }

  test('winget-shaped Bun with no bunx: the install runs as `bun x` through setup\'s resolver and succeeds', () => {
    const bun = wingetBun('exit 0');
    try {
      const r = runBlock({ probe: 'fail-then-ok', env: bun.env });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('REASON=\n');
      expect(r.stdout).toContain('REACHED_END=1');
      expect(fs.readFileSync(path.join(bun.dir, 'calls'), 'utf-8')).toBe('x playwright install chromium\n');
    } finally {
      bun.cleanup();
    }
  });

  test('exit 127 from the installer names the resolved bun and both skip commands, not the network', () => {
    const bun = wingetBun('exit 127');
    try {
      const r = runBlock({ probe: 'fail', env: bun.env });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('REASON=chromium-install\n');
      expect(r.stderr).toContain(`${path.join(bun.dir, 'bun')} x playwright install chromium exited 127 (command not found); install Bun from bun.sh (winget Bun ships no bunx), or skip with ./setup --no-browser (Git Bash) or .\\setup.ps1 --no-browser (PowerShell)`);
      expect(r.stderr).not.toContain('offline, proxy');
    } finally {
      bun.cleanup();
    }
  });

  test('the installer stub sees `x playwright install chromium`', () => {
    const r = runBlock({ probe: 'fail-then-ok', bunx: 'exit 0' });
    expect(fs.readFileSync(path.join(r.tmp, 'mark'), 'utf-8')).toContain('bun-x-called args=x playwright install chromium override=unset');
  });

  test('fresh install happy path: probe fails, install succeeds, re-probe passes → no reason, lock released, EXIT trap restored', () => {
    const r = runBlock({ probe: 'fail-then-ok', bunx: 'exit 0' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REASON=\n');
    expect(r.stdout).toContain('REACHED_END=1');
    // Installer ran exactly once (no override on a non-26.04 path).
    const mark = fs.readFileSync(path.join(r.tmp, 'mark'), 'utf-8');
    expect(mark.split('\n').filter((l) => l.startsWith('bun-x-called')).length).toBe(1);
    expect(mark).toContain('override=unset');
    // The mkdir-mutex is released for the next setup...
    expect(fs.existsSync(path.join(r.tmp, 'gstack-playwright-install.lock'))).toBe(false);
    // ...and the chained trap was restored, so cleanup_copied_bun still fires at exit.
    expect(fs.readFileSync(path.join(r.tmp, 'mark.exit'), 'utf-8')).toContain('cleanup');
  });

  test('failed install still releases the lock and keeps cleanup_copied_bun on the EXIT trap', () => {
    const r = runBlock({ probe: 'fail', bunx: 'exit 7' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REASON=chromium-install\n');
    expect(fs.existsSync(path.join(r.tmp, 'gstack-playwright-install.lock'))).toBe(false);
    expect(fs.readFileSync(path.join(r.tmp, 'mark.exit'), 'utf-8')).toContain('cleanup');
  });

  test('Ubuntu 26.04 override reaches the installer as PLAYWRIGHT_HOST_PLATFORM_OVERRIDE (#2101)', () => {
    const r = runBlock({ probe: 'fail-then-ok', bunx: 'exit 0', platformOverride: 'ubuntu24.04-x64' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REASON=\n');
    expect(fs.readFileSync(path.join(r.tmp, 'mark'), 'utf-8')).toContain('override=ubuntu24.04-x64');
  });

  test('Windows without Node.js: reason windows-no-node, setup continues (was: exit 1), post-install probe skipped', () => {
    const { bin, cleanup } = pathWithoutNode();
    try {
      const r = runBlock({ probe: 'fail', bunx: 'exit 0', isWindows: '1', env: { PATH: bin } });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('REASON=windows-no-node\n');
      expect(r.stdout).toContain('REACHED_END=1');
      expect(r.stderr).toContain('nodejs.org');
      // The install itself ran; only the Node verification failed.
      expect(fs.readFileSync(path.join(r.tmp, 'mark'), 'utf-8')).toContain('bun-x-called');
    } finally {
      cleanup();
    }
  });

  test('Windows with Node.js but npm cannot install playwright/@ngrok: reason windows-node-modules, setup continues', () => {
    const r = runBlock({
      probe: 'fail', bunx: 'exit 0', isWindows: '1',
      prelude: 'node() { return 1; }\nnpm() { echo "npm $*" >> "$MARK"; return 1; }',
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REASON=windows-node-modules\n');
    expect(r.stdout).toContain('REACHED_END=1');
    expect(r.stdout).toContain('Windows detected');
    expect(fs.readFileSync(path.join(r.tmp, 'mark'), 'utf-8')).toContain('npm install --no-save playwright');
  });

  test('Windows without the C++ runtime ngrok needs: the browser still counts as working, and npm is not asked to help', () => {
    const r = runBlock({
      probe: 'fail-then-ok', bunx: 'exit 0', isWindows: '1',
      prelude: 'node() { case "$*" in *ngrok*) return 1 ;; esac; return 0; }\nnpm() { echo "npm $*" >> "$MARK"; return 1; }',
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REASON=\n');
    expect(r.stdout).toContain('winget install --source winget Microsoft.VCRedist.2015+.x64');
    expect(fs.readFileSync(path.join(r.tmp, 'mark'), 'utf-8')).not.toContain('npm');
  });

  test('Windows with Node.js loading Playwright but the launch probe failing: Windows-specific post-install-launch hint', () => {
    const r = runBlock({ probe: 'fail', bunx: 'exit 0', isWindows: '1', prelude: 'node() { return 0; }' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REASON=post-install-launch\n');
    expect(r.stderr).toContain('via Node.js');
    expect(r.stderr).toContain('oven-sh/bun#4253');
    // The Linux userns hint belongs to the other arm.
    expect(r.stderr).not.toContain('GSTACK_CHROMIUM_NO_SANDBOX');
  });
});

/** The 2b emoji-font step: the daemon font refresh must only run when the
 *  browser actually works — otherwise setup prints a second failure line. */
function runEmojiStep(reason: string, fontOk: boolean): { stdout: string; stderr: string; status: number } {
  const emoji = slice(BLOCK_END, '# 3. Ensure ~/.gstack global state directory exists');
  const script = [
    'set -e',
    `_PW_FAIL_REASON="${reason}"`,
    `ensure_emoji_font() { return ${fontOk ? 0 : 1}; }`,
    'refresh_browse_daemon_for_fonts() { echo REFRESHED; }',
    emoji,
    'echo "REACHED_END=1"',
  ].join('\n');
  const r = runBashScript(script, { timeout: 10_000 });
  if (/command not found/.test(r.stderr ?? '')) throw new Error(`harness drift (missing extracted helper):\n${r.stderr}`);
  return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', status: r.status ?? -1 };
}

describe('setup: emoji-font daemon refresh is gated on Chromium availability', () => {
  test('font installed + Chromium usable → daemon refreshed; font installed + Chromium unavailable → no refresh; font missing → note, no refresh', () => {
    const usable = runEmojiStep('', true);
    expect(usable.status).toBe(0);
    expect(usable.stdout).toContain('REFRESHED');
    expect(usable.stdout).toContain('REACHED_END=1');

    const unavailable = runEmojiStep('chromium-install', true);
    expect(unavailable.status).toBe(0);
    expect(unavailable.stdout).not.toContain('REFRESHED');
    expect(unavailable.stdout).toContain('REACHED_END=1');

    const noFont = runEmojiStep('', false);
    expect(noFont.status).toBe(0);
    expect(noFont.stdout).not.toContain('REFRESHED');
    expect(noFont.stderr).toContain('could not auto-install a color-emoji font');
    expect(noFont.stdout).toContain('REACHED_END=1');
  });
});

/** The final summary block, executed with a recording telemetry stub. */
function runSummary(reason: string, telemetry: 'ok' | 'fail' | 'missing', prelude: string[] = [], env: Record<string, string> = {}): { stdout: string; stderr: string; status: number; argv: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-pw-summary-'));
  try {
    const argvFile = path.join(tmp, 'telemetry.argv');
    if (telemetry !== 'missing') {
      fs.mkdirSync(path.join(tmp, 'bin'));
      const stub = path.join(tmp, 'bin', 'gstack-telemetry-log');
      fs.writeFileSync(stub, `#!/usr/bin/env bash\necho "$@" >> "${argvFile}"\nexit ${telemetry === 'ok' ? 0 : 1}\n`);
      fs.chmodSync(stub, 0o755);
    }
    const tail = SETUP_SRC.slice(SETUP_SRC.indexOf('# ─── Chromium bootstrap summary'));
    const script = [
      'set -e',
      'QUIET=0',
      'log() { [ "$QUIET" -eq 0 ] && echo "$@" || true; }',
      `SOURCE_GSTACK_DIR="${tmp}"`,
      `_PW_FAIL_REASON="${reason}"`,
      extractFn('_setup_ready_line'),
      ...prelude,
      tail,
      'echo "REACHED_END=1"',
    ].join('\n');
    const r = runBashScript(script, { timeout: 10_000, env: { ...process.env, ...env } });
    if (/command not found/.test(r.stderr ?? '')) throw new Error(`harness drift (missing extracted helper):\n${r.stderr}`);
    const argv = fs.existsSync(argvFile) ? fs.readFileSync(argvFile, 'utf-8') : '';
    return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', status: r.status ?? -1, argv };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

describe('setup: Chromium bootstrap summary block executes', () => {
  test('names the reason and the affected skills; hints are reason-specific; telemetry gets the reason code only', () => {
    const timeout = runSummary('chromium-install-timeout', 'ok');
    expect(timeout.status).toBe(0);
    expect(timeout.stdout).toContain('Browser unavailable: Chromium bootstrap did not complete (chromium-install-timeout)');
    for (const skill of ['/canary', '/browse', 'make-pdf', '/pair-agent']) {
      expect(timeout.stdout).toContain(skill);
    }
    expect(timeout.stdout).toContain('GSTACK_PLAYWRIGHT_INSTALL_TIMEOUT=1800');
    expect(timeout.stdout).not.toContain('GSTACK_CHROMIUM_NO_SANDBOX');
    // Reason code only, never a path or command line; --no-sweep keeps the
    // one-shot event from finalizing other sessions' pending markers.
    expect(timeout.argv.trim()).toBe('--event-type onboarding --skill _setup_playwright --outcome chromium-install-timeout --no-sweep');

    const launch = runSummary('post-install-launch', 'ok');
    expect(launch.stdout).not.toContain('GSTACK_CHROMIUM_NO_SANDBOX');
    expect(launch.stdout).not.toContain('AppArmor'); expect(launch.stdout).not.toContain('Ubuntu');
    expect(launch.stdout).not.toContain('GSTACK_PLAYWRIGHT_INSTALL_TIMEOUT=1800');
    expect(launch.argv.trim()).toBe('--event-type onboarding --skill _setup_playwright --outcome post-install-launch --no-sweep');

    const sandbox = runSummary('post-install-sandbox', 'ok');
    expect(sandbox.stdout).toContain('GSTACK_CHROMIUM_NO_SANDBOX=1');
    expect(sandbox.stdout).not.toContain('GSTACK_PLAYWRIGHT_INSTALL_TIMEOUT=1800');
    expect(sandbox.argv.trim()).toBe('--event-type onboarding --skill _setup_playwright --outcome post-install-sandbox --no-sweep');

    const missingLibs = runSummary('post-install-missing-libs', 'ok');
    expect(missingLibs.stdout).toContain('Browser unavailable: Chromium bootstrap did not complete (post-install-missing-libs)');
    expect(missingLibs.stdout).not.toContain('GSTACK_CHROMIUM_NO_SANDBOX');
    expect(missingLibs.stdout).not.toContain('AppArmor');
    expect(missingLibs.argv.trim()).toBe('--event-type onboarding --skill _setup_playwright --outcome post-install-missing-libs --no-sweep');

    const nav = runSummary('post-install-navigate', 'ok');
    expect(nav.stdout).toContain('navigation');
    expect(nav.stdout).not.toContain('GSTACK_CHROMIUM_NO_SANDBOX');
    expect(nav.argv.trim()).toBe('--event-type onboarding --skill _setup_playwright --outcome post-install-navigate --no-sweep');

    const close = runSummary('post-install-close', 'ok');
    expect(close.stdout).toContain('close');
    expect(close.stdout).not.toContain('GSTACK_CHROMIUM_NO_SANDBOX');
    expect(close.argv.trim()).toBe('--event-type onboarding --skill _setup_playwright --outcome post-install-close --no-sweep');

    const offline = runSummary('chromium-install', 'ok');
    expect(offline.stdout).toContain('Browser unavailable');
    expect(offline.stdout).not.toContain('GSTACK_CHROMIUM_NO_SANDBOX');
    expect(offline.stdout).not.toContain('GSTACK_PLAYWRIGHT_INSTALL_TIMEOUT=1800');
  });

  test('post-install-missing-libs and post-install-sandbox summary hints adapt to Linux distro without leaking paths to telemetry', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-pw-os-'));
    try {
      const mkOs = (name: string, body: string) => {
        const root = path.join(tmp, name);
        fs.mkdirSync(path.join(root, 'etc'), { recursive: true });
        fs.writeFileSync(path.join(root, 'etc/os-release'), body);
        return root;
      };
      const debian = runSummary('post-install-missing-libs', 'ok', [], { GSTACK_OS_RELEASE_ROOT: mkOs('deb', 'ID=debian\nVERSION_ID="13"\n') });
      expect(debian.stdout).toContain('playwright install-deps chromium');
      expect(debian.stdout).not.toContain('AppArmor');
      expect(debian.stdout).not.toContain('GSTACK_CHROMIUM_NO_SANDBOX');
      expect(debian.argv.trim()).toBe('--event-type onboarding --skill _setup_playwright --outcome post-install-missing-libs --no-sweep');

      const fedora = runSummary('post-install-missing-libs', 'ok', [], { GSTACK_OS_RELEASE_ROOT: mkOs('fed', "ID='fedora'\nVERSION_ID='41'\n") });
      expect(fedora.stdout).toContain('dnf install');
      expect(fedora.stdout).not.toContain('playwright install-deps');
      expect(fedora.stdout).not.toContain('GSTACK_CHROMIUM_NO_SANDBOX');

      const arch = runSummary('post-install-missing-libs', 'ok', [], { GSTACK_OS_RELEASE_ROOT: mkOs('arch', 'ID=arch\n') });
      expect(arch.stdout).toContain('pacman -S');
      expect(arch.stdout).not.toContain('playwright install-deps');

      const alpine = runSummary('post-install-missing-libs', 'ok', [], { GSTACK_OS_RELEASE_ROOT: mkOs('alp', 'ID=alpine\nVERSION_ID="3.21"\n') });
      expect(alpine.stdout).toContain('apk add');
      expect(alpine.stdout).toContain('GSTACK_CHROMIUM_PATH');

      const suse = runSummary('post-install-missing-libs', 'ok', [], { GSTACK_OS_RELEASE_ROOT: mkOs('suse', 'ID=opensuse-tumbleweed\nID_LIKE="opensuse suse"\n') });
      expect(suse.stdout).toContain('zypper install');

      const ubuntuSandbox = runSummary('post-install-sandbox', 'ok', [], { GSTACK_OS_RELEASE_ROOT: mkOs('ubu', 'ID=ubuntu\nVERSION_ID="24.04"\n') });
      expect(ubuntuSandbox.stdout).toContain('AppArmor');
      expect(ubuntuSandbox.stdout).toContain('GSTACK_CHROMIUM_NO_SANDBOX=1');

      const debianSandbox = runSummary('post-install-sandbox', 'ok', [], { GSTACK_OS_RELEASE_ROOT: mkOs('deb2', 'ID=debian\nVERSION_ID="13"\n') });
      expect(debianSandbox.stdout).toContain('user namespaces');
      expect(debianSandbox.stdout).toContain('GSTACK_CHROMIUM_NO_SANDBOX=1');
      expect(debianSandbox.stdout).not.toContain('AppArmor'); expect(debianSandbox.stdout).not.toContain('Ubuntu');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('silent when Chromium is fine; a missing or failing telemetry binary never breaks the tail of setup', () => {
    const fine = runSummary('', 'ok');
    expect(fine.status).toBe(0);
    expect(fine.stdout).toBe('REACHED_END=1\n');
    expect(fine.argv).toBe('');

    const missing = runSummary('chromium-install', 'missing');
    expect(missing.status).toBe(0);
    expect(missing.stdout).toContain('Browser unavailable');
    expect(missing.stdout).toContain('REACHED_END=1');

    const failing = runSummary('chromium-install', 'fail');
    expect(failing.status).toBe(0);
    expect(failing.stdout).toContain('REACHED_END=1');
    expect(failing.argv).toContain('--outcome chromium-install');
  });

  test('the summary names foreign entries left untouched and customized SKILL.md files moved to the backup root', () => {
    const r = runSummary('', 'missing', ['_FOREIGN_SKIPPED_ENTRIES=(qa)', '_BACKED_UP_SKILL_MDS=(ship review)', '_SKILL_BACKUP_ROOT="/tmp/gstack-bk/20260904"']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Not registered (a skill you own already uses the name; left untouched): qa');
    expect(r.stdout).toContain("Moved 2 customized SKILL.md file(s) to /tmp/gstack-bk/20260904 before installing gstack's: ship review");
    expect(r.stdout).not.toContain('Browser unavailable');
    expect(r.stdout).toContain('REACHED_END=1');
    // Nothing to report → neither line.
    const quiet = runSummary('', 'missing');
    expect(quiet.stdout).not.toContain('Not registered');
    expect(quiet.stdout).not.toContain('Moved ');
  });

  test('an explicit opt-out (skipped) is reported as a choice, not a failure, and sends no telemetry', () => {
    const skipped = runSummary('skipped', 'ok');
    expect(skipped.status).toBe(0);
    expect(skipped.stdout).toContain('Chromium install skipped by request (GSTACK_SKIP_PLAYWRIGHT=1)');
    expect(skipped.stdout).not.toContain('Browser unavailable');
    expect(skipped.stdout).not.toContain('Fix the cause');
    expect(skipped.argv).toBe('');
  });

  test('GSTACK_PLAYWRIGHT_INSTALL_TIMEOUT=0, 000, or a value past nine digits means the default, not kill-on-first-poll or unbounded', () => {
    // The knob's normalization lines run alone: the deadline each raw value becomes,
    // without waiting through a block run per value (exit-3 classification is the 'soon' test).
    const parse = slice('_PW_INSTALL_TIMEOUT="${GSTACK_PLAYWRIGHT_INSTALL_TIMEOUT:-600}"', 'if [ "${GSTACK_SKIP_PLAYWRIGHT:-0}" = "1" ]');
    const values = ['0', '000', '99999999999999999999', 'abc', '', '0001', '0600'];
    const parsed = runBashScript(values.map((v) => `GSTACK_PLAYWRIGHT_INSTALL_TIMEOUT='${v}'\n${parse}\necho "$_PW_INSTALL_TIMEOUT"`).join('\n'), { timeout: 10_000 });
    expect(parsed.status).toBe(0);
    expect(parsed.stdout.trim().split('\n')).toEqual(['600', '600', '600', '600', '600', '1', '600']);
    // A wedged installer under "000" is still bounded by the DEFAULT, so with a
    // 1s override written as "0001" it is killed and classified as a timeout.
    const bounded = runBlock({ probe: 'fail', bunx: 'sleep 30', env: { GSTACK_PLAYWRIGHT_INSTALL_TIMEOUT: '0001' } });
    expect(bounded.stdout).toContain('REASON=chromium-install-timeout\n');
  }, 30_000);
});

/**
 * .gstack-owned marker (#2119): Windows installs COPY SKILL.md, so there is no
 * symlink to readlink. link_claude_skill_dirs writes the marker; gstack-relink
 * and cleanup_old_claude_symlinks prove provenance by it instead of by name.
 */
function runLinker(opts: {
  isWindows: '0' | '1';
  payload: string[];
  plant?: (skills: string, payload: string) => void;
}): { status: number; stdout: string; stderr: string; skills: string; payload: string; tmp: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-marker-'));
  const skills = path.join(tmp, 'skills');
  const payload = path.join(skills, 'gstack');
  fs.mkdirSync(payload, { recursive: true });
  for (const name of opts.payload) {
    fs.mkdirSync(path.join(payload, name));
    fs.writeFileSync(path.join(payload, name, 'SKILL.md'), `---\nname: ${name}\n---\n<!-- AUTO-GENERATED from SKILL.md.tmpl — do not edit directly -->\n<!-- Regenerate: bun run gen:skill-docs -->\n# ${name}\n`);
  }
  opts.plant?.(skills, payload);
  const script = [
    'set -e',
    `IS_WINDOWS=${opts.isWindows}`,
    'SKILL_PREFIX=0',
    // Keep the operator's real render dir out of the picture.
    `GSTACK_USER_RENDER_DIR="${path.join(tmp, 'no-render')}"`,
    '_link_skill_runtime_assets() { :; }',
    '_print_windows_copy_note_once() { :; }',
    '_FOREIGN_SKIPPED_ENTRIES=()',
    extractFn('_link_or_copy'),
    `. "${path.join(ROOT, 'bin/gstack-skill-name.sh')}"`,
    extractFn('_gstack_link_target_abs'),
    extractFn('_gstack_target_is_ours'),
    extractFn('_claude_entry_is_ours'),
    extractFn('_claude_entry_is_foreign'),
    extractFn('_write_owned_marker'),
    extractFn('_gstack_generated_header'),
    extractFn('_claude_entry_owned_strongly'),
    extractFn('_backup_skill_md'),
    extractFn('_cleanup_weak_dir'),
    extractFn('_gstack_dir_only_links'),
    extractFn('_cleanup_linked_dir'),
    '_BACKED_UP_SKILL_MDS=()',
    '_SKILL_BACKUP_ROOT="$HOME/.gstack/backups/skills/test"',
    extractFn('link_claude_skill_dirs'),
    extractFn('cleanup_old_claude_symlinks'),
    `link_claude_skill_dirs "${payload}" "${skills}"`,
    'echo "FOREIGN=${_FOREIGN_SKIPPED_ENTRIES[*]:-}"',
  ].join('\n');
  const r = runBashScript(script, { timeout: 10_000, env: { PATH: process.env.PATH ?? '', HOME: tmp } });
  if (/command not found/.test(r.stderr ?? '')) throw new Error(`harness drift (missing extracted helper):\n${r.stderr}`);
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '', skills, payload, tmp };
}

describe.skipIf(process.platform === 'win32')('setup: .gstack-owned ownership marker for Windows copy installs (#2119)', () => {
  test('the marker is written beside a COPIED SKILL.md (IS_WINDOWS=1) and beside a symlinked one (IS_WINDOWS=0): a directory we created is ours on every platform', () => {
    const win = runLinker({ isWindows: '1', payload: ['qa', 'ship'] });
    try {
      expect(win.status).toBe(0);
      for (const name of ['qa', 'ship']) {
        const md = path.join(win.skills, name, 'SKILL.md');
        expect(fs.lstatSync(md).isSymbolicLink()).toBe(false);
        expect(fs.existsSync(path.join(win.skills, name, '.gstack-owned'))).toBe(true);
      }
      expect(win.stdout).toContain('linked skills: qa ship');
    } finally {
      fs.rmSync(win.tmp, { recursive: true, force: true });
    }

    const unix = runLinker({ isWindows: '0', payload: ['qa'] });
    try {
      expect(unix.status).toBe(0);
      expect(fs.lstatSync(path.join(unix.skills, 'qa', 'SKILL.md')).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(path.join(unix.skills, 'qa', '.gstack-owned'))).toBe(true);
    } finally {
      fs.rmSync(unix.tmp, { recursive: true, force: true });
    }
  });

  test('marker writer → cleanup reader: copies the Windows linker marked are reaped on a mode flip; an unmarked same-name skill survives', () => {
    // Phase 1: a Windows install links qa + ship (copies + markers).
    const r = runLinker({ isWindows: '1', payload: ['qa', 'ship'] });
    try {
      expect(r.status).toBe(0);
      expect(fs.existsSync(path.join(r.skills, 'qa', '.gstack-owned'))).toBe(true);
      expect(fs.existsSync(path.join(r.skills, 'ship', '.gstack-owned'))).toBe(true);
      // Phase 2: the payload now also ships `review`, and the user has their
      // OWN hand-written `review` (no marker, not byte-identical, no generated
      // header) plus an unrelated `my-own`. A mode flip runs the cleanup.
      fs.mkdirSync(path.join(r.payload, 'review'));
      fs.writeFileSync(path.join(r.payload, 'review', 'SKILL.md'), '---\nname: review\n---\n<!-- AUTO-GENERATED from SKILL.md.tmpl — do not edit directly -->\n<!-- Regenerate: bun run gen:skill-docs -->\n# review\n');
      fs.mkdirSync(path.join(r.skills, 'review'));
      fs.writeFileSync(path.join(r.skills, 'review', 'SKILL.md'), '---\nname: review\n---\n# mine, hand-written\n');
      fs.mkdirSync(path.join(r.skills, 'my-own'));
      fs.writeFileSync(path.join(r.skills, 'my-own', 'SKILL.md'), '---\nname: my-own\n---\n');
      const flip = runBashScript([
        'set -e', 'IS_WINDOWS=1',
        extractFn('_gstack_link_target_abs'), extractFn('_gstack_target_is_ours'), extractFn('_gstack_dir_only_links'), extractFn('_cleanup_linked_dir'), extractFn('_gstack_generated_header'), extractFn('_cleanup_weak_dir'), extractFn('_backup_skill_md'), '_BACKED_UP_SKILL_MDS=()', '_SKILL_BACKUP_ROOT="$HOME/.gstack/backups/skills/test"',
        extractFn('cleanup_old_claude_symlinks'),
        `cleanup_old_claude_symlinks "${r.payload}" "${r.skills}"`,
      ].join('\n'), { timeout: 10_000 });
      expect(flip.status).toBe(0);
      expect(flip.stdout).toContain('cleaned up old entries:');
      expect(flip.stdout).toContain('qa');
      expect(flip.stdout).toContain('ship');
      expect(flip.stdout).not.toContain('review');
      expect(fs.readdirSync(r.skills).sort()).toEqual(['gstack', 'my-own', 'review']);
      expect(fs.readFileSync(path.join(r.skills, 'review', 'SKILL.md'), 'utf-8')).toContain('mine, hand-written');
    } finally {
      fs.rmSync(r.tmp, { recursive: true, force: true });
    }
  });
});

describe('setup: post-install failure classification (missing libs, sandbox, navigate, close, launch)', () => {
  function runClassified(opts: {
    firstProbeErr: string;
    firstProbeStage?: string;
    firstProbeRc?: number;
    secondProbeErr?: string;
    secondProbeStage?: string;
    secondProbeRc?: number;
    osRelease?: string;
    extraPrelude?: string;
    isWindows?: '0' | '1';
  }) {
    const osTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-pw-classify-'));
    try {
      if (opts.osRelease) {
        fs.mkdirSync(path.join(osTmp, 'etc'), { recursive: true });
        fs.writeFileSync(path.join(osTmp, 'etc/os-release'), opts.osRelease);
      }
      const secondErr = opts.secondProbeErr ?? opts.firstProbeErr;
      const secondStage = opts.secondProbeStage ?? opts.firstProbeStage ?? 'launch';
      const secondRc = opts.secondProbeRc ?? opts.firstProbeRc ?? 1;
      const prelude = [
        'ensure_playwright_browser() {',
        '  if [ ! -f "$MARK.p1" ]; then',
        '    : > "$MARK.p1"',
        '    _PW_PROBE_STAGE=' + JSON.stringify(opts.firstProbeStage ?? 'launch'),
        '    _PW_PROBE_ERR=' + JSON.stringify(opts.firstProbeErr),
        '    _PW_PROBE_RC=' + String(opts.firstProbeRc ?? 1),
        '    return ' + String(opts.firstProbeRc ?? 1),
        '  fi',
        '  _PW_PROBE_STAGE=' + JSON.stringify(secondStage),
        '  _PW_PROBE_ERR=' + JSON.stringify(secondErr),
        '  _PW_PROBE_RC=' + String(secondRc),
        '  return ' + String(secondRc),
        '}',
        opts.extraPrelude ?? '',
      ].join('\n');
      const r = runBlock({
        probe: 'fail',
        bunx: 'exit 0',
        isWindows: opts.isWindows ?? '0',
        prelude,
        env: opts.osRelease ? { GSTACK_OS_RELEASE_ROOT: osTmp } : {},
      });
      const mark = fs.existsSync(path.join(r.tmp, 'mark')) ? fs.readFileSync(path.join(r.tmp, 'mark'), 'utf-8') : '';
      return { ...r, mark };
    } finally {
      fs.rmSync(osTmp, { recursive: true, force: true });
    }
  }

  test('missing shared libraries on Debian classifies as post-install-missing-libs with playwright install-deps hint and NO Ubuntu AppArmor hint', () => {
    const r = runClassified({
      firstProbeErr: "browserType.launch: Executable doesn't exist at /cache/chrome",
      secondProbeErr: '[pid=993][err] /root/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell: error while loading shared libraries: libglib-2.0.so.0: cannot open shared object file: No such file or directory',
      osRelease: 'ID=debian\nVERSION_ID="13"\n',
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REASON=post-install-missing-libs\n');
    expect(r.stderr).toContain('libglib-2.0.so.0');
    expect(r.stderr).toContain('playwright install-deps chromium');
    expect(r.stderr).not.toContain('GSTACK_CHROMIUM_NO_SANDBOX');
    expect(r.stderr).not.toContain('AppArmor');
    expect(r.mark).toContain('bun-x-called');
  });

  test('already-installed Chromium hitting missing shared libs on first probe skips redundant download', () => {
    const r = runClassified({
      firstProbeErr: 'chrome-headless-shell: error while loading shared libraries: libnss3.so: cannot open shared object file: No such file or directory',
      osRelease: 'ID=debian\nVERSION_ID="13"\n',
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REASON=post-install-missing-libs\n');
    expect(r.stderr).toContain('libnss3.so');
    expect(r.mark).toBe('');
  });

  test('real file + ldd fallback classifies missing libs cleanly when stderr only reports exitCode=127', () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-ldd-bin-'));
    const fakeBin = path.join(binDir, 'chrome-headless-shell');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 127\n', { mode: 0o755 });
    try {
      const r = runClassified({
        firstProbeErr: "browserType.launch: Executable doesn't exist",
        secondProbeErr: '<launching> ' + fakeBin + ' --headless\n[pid=9] <process did exit: exitCode=127, signal=null>',
        osRelease: 'ID=debian\nVERSION_ID="13"\n',
        extraPrelude: [
          'uname() { echo Linux; }',
          'ldd() { printf "\tlibglib-2.0.so.0 => not found\n\tlibnss3.so => not found\n\tlibc.so.6 => /lib/libc.so.6\n"; }',
        ].join('\n'),
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('REASON=post-install-missing-libs\n');
      expect(r.stderr).toContain('libglib-2.0.so.0');
      expect(r.stderr).not.toContain('GSTACK_CHROMIUM_NO_SANDBOX');
    } finally {
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  });

  test('AppArmor/user-namespace denial classifies as post-install-sandbox with opt-in GSTACK_CHROMIUM_NO_SANDBOX=1', () => {
    const r = runClassified({
      firstProbeErr: "browserType.launch: Executable doesn't exist",
      secondProbeErr: '[pid=42][err] FATAL:zygote_host_impl_linux.cc:144 No usable sandbox! Ubuntu 23.10+ AppArmor disabled unprivileged user namespaces',
      osRelease: 'ID=ubuntu\nVERSION_ID="24.04"\n',
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REASON=post-install-sandbox\n');
    expect(r.stderr).toContain('AppArmor');
    expect(r.stderr).toContain('GSTACK_CHROMIUM_NO_SANDBOX=1');
  });

  test('page navigation failure classifies as post-install-navigate with NO sandbox hint', () => {
    const r = runClassified({
      firstProbeErr: "browserType.launch: Executable doesn't exist",
      secondProbeStage: 'navigate',
      secondProbeErr: 'page.setContent: Timeout 15000ms exceeded',
      osRelease: 'ID=debian\nVERSION_ID="13"\n',
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REASON=post-install-navigate\n');
    expect(r.stderr).toContain('Timeout 15000ms exceeded');
    expect(r.stderr).not.toContain('GSTACK_CHROMIUM_NO_SANDBOX');
  });

  test('shutdown/close failure and close timeout classify as post-install-close with NO sandbox hint', () => {
    const err = runClassified({
      firstProbeErr: "browserType.launch: Executable doesn't exist",
      secondProbeStage: 'close',
      secondProbeErr: 'browser.close: Target closed unexpectedly',
    });
    expect(err.status).toBe(0);
    expect(err.stdout).toContain('REASON=post-install-close\n');
    expect(err.stderr).toContain('Target closed unexpectedly');
    expect(err.stderr).not.toContain('GSTACK_CHROMIUM_NO_SANDBOX');

    const timedOut = runClassified({
      firstProbeErr: "browserType.launch: Executable doesn't exist",
      secondProbeStage: 'close',
      secondProbeErr: '',
      secondProbeRc: 124,
    });
    expect(timedOut.status).toBe(0);
    expect(timedOut.stdout).toContain('REASON=post-install-close\n');
    expect(timedOut.stderr).toContain('timed out');
    expect(timedOut.stderr).not.toContain('GSTACK_CHROMIUM_NO_SANDBOX');
  });

  test('unknown launch failure retains actionable sanitized diagnostic (masks HOME) with NO sandbox hint', () => {
    const r = runClassified({
      firstProbeErr: "browserType.launch: Executable doesn't exist",
      secondProbeErr: 'spawn ' + '$HOME' + '/custom/chrome ENOEXEC: wrong executable architecture',
      extraPrelude: 'ensure_playwright_browser() { if [ ! -f "$MARK.p1" ]; then : > "$MARK.p1"; _PW_PROBE_STAGE=launch; _PW_PROBE_ERR="Executable missing"; _PW_PROBE_RC=1; return 1; fi; _PW_PROBE_STAGE=launch; _PW_PROBE_ERR="spawn $HOME/custom/chrome ENOEXEC: wrong executable architecture"; _PW_PROBE_RC=1; return 1; }',
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REASON=post-install-launch\n');
    expect(r.stderr).toContain('ENOEXEC');
    expect(r.stderr).toContain('~/custom/chrome');
    expect(r.stderr).not.toContain(r.tmp + '/custom/chrome');
    expect(r.stderr).not.toContain('GSTACK_CHROMIUM_NO_SANDBOX');
    expect(r.stderr).not.toContain('AppArmor');
    expect(r.stderr).not.toContain('Ubuntu');
  });

  test('Alpine/musl: musl ldd stderr and real ELF PT_INTERP mismatch (even with spaces) classify as post-install-missing-libs; existing-interp ELF & navigate stage do not', () => {
function makeElfWithInterp(filePath: string, interp: string) {
  const interpBuf = Buffer.from(interp + '\0', 'utf8');
  const buf = Buffer.alloc(128 + interpBuf.length);
  buf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0], 0);
  buf.writeUInt16LE(2, 16); buf.writeUInt16LE(62, 18); buf.writeUInt32LE(1, 20);
  buf.writeBigUInt64LE(64n, 32);
  buf.writeUInt16LE(64, 52); buf.writeUInt16LE(56, 54); buf.writeUInt16LE(1, 56);
  buf.writeUInt32LE(3, 64);
  buf.writeBigUInt64LE(128n, 72);
  buf.writeBigUInt64LE(BigInt(interpBuf.length), 96);
  interpBuf.copy(buf, 128);
  fs.writeFileSync(filePath, buf, { mode: 0o755 });
}
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack alpine bin '));
    const missingInterpElf = path.join(binDir, 'chrome-headless-shell');
    makeElfWithInterp(missingInterpElf, '/nonexistent/ld-linux-x86-64.so.2');
    const validInterpElf = path.join(binDir, 'valid-interp-chrome');
    makeElfWithInterp(validInterpElf, binDir);
    try {
      const muslLdd = runClassified({
        firstProbeErr: "browserType.launch: Executable doesn't exist",
        secondProbeErr: '<launching> ' + missingInterpElf + ' --disable-field-trial-config --no-sandbox --disable-gpu --headless\n[pid=9] <process did exit: exitCode=127>',
        osRelease: "ID='alpine'\nVERSION_ID='3.21'\n",
        extraPrelude: [
          'uname() { echo Linux; }',
          'ldd() { printf "Error loading shared library libglib-2.0.so.0: No such file or directory (needed by %s)\nError loading shared library libnss3.so: No such file or directory\n" "$1" >&2; return 1; }',
        ].join('\n'),
      });
      expect(muslLdd.status).toBe(0);
      expect(muslLdd.stdout).toContain('REASON=post-install-missing-libs\n');
      expect(muslLdd.stderr).toContain('libglib-2.0.so.0 (+1 more)');
      expect(muslLdd.stderr).toContain('apk add --no-cache chromium');
      expect(muslLdd.stderr).toContain('GSTACK_CHROMIUM_PATH=/usr/bin/chromium-browser');

      const ptInterpEnoent = runClassified({
        firstProbeErr: 'browserType.launch: Failed to launch: Error: spawn ' + missingInterpElf + ' ENOENT',
        osRelease: 'ID=alpine\nVERSION_ID="3.21"\n',
        extraPrelude: ['uname() { echo Linux; }', 'ldd() { return 1; }'].join('\n'),
      });
      expect(ptInterpEnoent.status).toBe(0);
      expect(ptInterpEnoent.stdout).toContain('REASON=post-install-missing-libs\n');
      expect(ptInterpEnoent.stderr).toContain('missing ELF dynamic linker');
      expect(ptInterpEnoent.stderr).toContain('apk add --no-cache chromium');
      expect(ptInterpEnoent.mark).toBe('');

      // Negative control 1: existing PT_INTERP at launch is NOT misclassified as musl-incompatible.
      const validLaunch = runClassified({
        firstProbeErr: "browserType.launch: Executable doesn't exist",
        secondProbeErr: 'browserType.launch: Failed to launch: Error: spawn ' + validInterpElf + ' ENOENT',
        osRelease: 'ID=debian\nVERSION_ID="13"\n',
        extraPrelude: ['uname() { echo Linux; }', 'ldd() { return 1; }'].join('\n'),
      });
      expect(validLaunch.status).toBe(0);
      expect(validLaunch.stdout).toContain('REASON=post-install-launch\n');
      expect(validLaunch.stderr).not.toContain('musl incompatible');

      // Negative control 2: stage=navigate takes precedence over missing-libs/spawn ENOENT.
      const navEnoent = runClassified({
        firstProbeErr: "browserType.launch: Executable doesn't exist",
        secondProbeStage: 'navigate',
        secondProbeErr: 'Error: spawn ' + missingInterpElf + ' ENOENT',
        osRelease: 'ID=debian\nVERSION_ID="13"\n',
        extraPrelude: ['uname() { echo Linux; }', 'ldd() { return 1; }'].join('\n'),
      });
      expect(navEnoent.status).toBe(0);
      expect(navEnoent.stdout).toContain('REASON=post-install-navigate\n');
    } finally {
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  });

  test('GSTACK_CHROMIUM_PATH skips Playwright download on failure and still probes when _PLAYWRIGHT_UNSUPPORTED_ARCH is set', () => {
    const r = runClassified({
      firstProbeErr: 'browserType.launch: Failed to launch: Error: spawn /custom/missing-chrome ENOENT',
      extraPrelude: 'export GSTACK_CHROMIUM_PATH=/custom/missing-chrome',
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REASON=post-install-launch\n');
    expect(r.stderr).toContain('ENOENT');
    expect(r.mark).toBe('');

    const customArch = runBlock({
      probe: 'ok',
      bunx: 'echo should-not-run >> "$MARK"',
      prelude: '_PLAYWRIGHT_UNSUPPORTED_ARCH=riscv64\nexport GSTACK_CHROMIUM_PATH=/usr/bin/chromium',
    });
    expect(customArch.status).toBe(0);
    expect(customArch.stdout).toContain('REASON=\n');
    expect(customArch.stderr).not.toContain('unsupported-platform');
  });

  test('HOME="/" does not corrupt slashes, boxed Playwright errors keep diagnostic text, and Windows navigate/close timeouts classify cleanly', () => {
    const rootHome = runClassified({
      firstProbeErr: "browserType.launch: Executable doesn't exist",
      secondProbeErr: '╔══════════════════════════════════════════════╗\n║ Host system is missing dependencies to run browsers. ║\n╚══════════════════════════════════════════════╝',
      extraPrelude: 'HOME="/"',
    });
    expect(rootHome.status).toBe(0);
    expect(rootHome.stdout).toContain('REASON=post-install-missing-libs\n');

    const rootHomeLaunch = runClassified({
      firstProbeErr: "browserType.launch: Executable doesn't exist",
      secondProbeErr: '╔══════════════════════╗\nError: /opt/bin/chrome failed with status 1',
      extraPrelude: 'HOME="/"',
    });
    expect(rootHomeLaunch.status).toBe(0);
    expect(rootHomeLaunch.stdout).toContain('REASON=post-install-launch\n');
    expect(rootHomeLaunch.stderr).toContain('/opt/bin/chrome');
    expect(rootHomeLaunch.stderr).not.toContain('~opt~bin~chrome');

    const winNavTimeout = runClassified({
      isWindows: '1',
      firstProbeErr: "browserType.launch: Executable doesn't exist",
      secondProbeStage: 'navigate',
      secondProbeErr: '',
      secondProbeRc: 124,
      extraPrelude: 'node() { return 0; }\nnpm() { return 99; }',
    });
    expect(winNavTimeout.status).toBe(0);
    expect(winNavTimeout.stdout).toContain('REASON=post-install-navigate\n');
    expect(winNavTimeout.stderr).toContain('page navigation timed out after 90s');
    expect(winNavTimeout.stderr).not.toMatch(/—\s*$/m);

    const winCloseErr = runClassified({
      isWindows: '1',
      firstProbeErr: "browserType.launch: Executable doesn't exist",
      secondProbeStage: 'close',
      secondProbeErr: 'Error: browser process died',
      extraPrelude: 'node() { return 0; }\nnpm() { return 99; }',
    });
    expect(winCloseErr.status).toBe(0);
    expect(winCloseErr.stdout).toContain('REASON=post-install-close\n');
    expect(winCloseErr.stderr).toContain('Error: browser process died');

    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-sb-enoent-'));
    const fakeBin = path.join(binDir, 'chrome');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    try {
      const postLaunchEnoentSandbox = runClassified({
        firstProbeErr: '<launching> ' + fakeBin + ' --headless\n[ERROR:bus.cc] failed ENOENT\n[FATAL:zygote_host_impl_linux.cc] No usable sandbox! unprivileged user namespaces disabled',
        osRelease: 'ID=ubuntu\nVERSION_ID="24.04"\n',
        extraPrelude: 'uname() { echo Linux; }\nldd() { return 1; }',
      });
      expect(postLaunchEnoentSandbox.status).toBe(0);
      expect(postLaunchEnoentSandbox.stdout).toContain('REASON=post-install-sandbox\n');
      expect(postLaunchEnoentSandbox.stderr).toContain('AppArmor');
      expect(postLaunchEnoentSandbox.stderr).toContain('GSTACK_CHROMIUM_NO_SANDBOX=1');
    } finally {
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  }, 15_000);
});

describe('setup: probe close timeout (issue #5629)', () => {
  const probeJs = (() => {
    const m = /^\s*probe_js='([^']*)'$/m.exec(SETUP_SRC);
    if (!m) throw new Error('probe_js not found in setup');
    return m[1]!;
  })();

  function runSetupProbe(kind: 'ok' | 'close-hang' | 'close-reject' | 'launch-hang', extraEnv: Record<string, string> = {}, timeoutMs = 3_000) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-pw-close-'));
    const killFile = path.join(dir, 'killed');
    fs.mkdirSync(path.join(dir, 'node_modules/playwright'), { recursive: true });
    const closeExpr = kind === 'close-hang' ? 'new Promise(() => {})'
      : kind === 'close-reject' ? 'Promise.reject(new Error("mock close boom"))'
      : 'Promise.resolve()';
    fs.writeFileSync(path.join(dir, 'node_modules/playwright/index.js'), [
      'const fs = require("fs");',
      'module.exports = { chromium: { launch: async () => {',
      `  if (${JSON.stringify(kind)} === "launch-hang") return new Promise(() => {});`,
      '  return {',
      '    version: () => "141.0.0",',
      '    newPage: async () => ({ setContent: async () => {}, textContent: async () => "ok", title: async () => "gstack smoke test" }),',
      `    process: () => ({ kill: (sig) => fs.writeFileSync(${JSON.stringify(killFile)}, String(sig)) }),`,
      `    close: () => ${closeExpr},`,
      '  };',
      '} } };',
    ].join('\n'));
    const stageFile = path.join(dir, 'stage');
    const t0 = Date.now();
    const r = spawnSync(process.execPath, ['-e', probeJs], {
      cwd: dir,
      encoding: 'utf8',
      timeout: timeoutMs,
      env: { PATH: process.env.PATH ?? '', HOME: dir, TMPDIR: dir, _GSTACK_PW_STAGE_FILE: stageFile, ...extraEnv },
    });
    const elapsedMs = Date.now() - t0;
    const stage = fs.existsSync(stageFile) ? fs.readFileSync(stageFile, 'utf8') : '';
    const killed = fs.existsSync(killFile) ? fs.readFileSync(killFile, 'utf8') : '';
    fs.rmSync(dir, { recursive: true, force: true });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', stage, killed, elapsedMs };
  }

  test('a close() that never resolves is killed at the limit and counted as passed', () => {
    const r = runSetupProbe('close-hang', { GSTACK_PW_CLOSE_TIMEOUT_MS: '100' });
    expect(r.status).toBe(0);
    expect(r.stage).toBe('ok');
    expect(r.killed).toBe('SIGKILL');
    expect(r.elapsedMs).toBeLessThan(3000);
  }, 10_000);

  test('a close() that rejects still fails at the close stage', () => {
    const r = runSetupProbe('close-reject', { GSTACK_PW_CLOSE_TIMEOUT_MS: '100' });
    expect(r.status).toBe(1);
    expect(r.stage).toBe('close');
    expect(r.stderr).toContain('mock close boom');
  }, 10_000);

  test('a launch that never resolves is still a failure', () => {
    const r = runSetupProbe('launch-hang', { GSTACK_PW_CLOSE_TIMEOUT_MS: '100' }, 800);
    expect(r.status).not.toBe(0);
    expect(r.stage).toBe('launch');
    expect(r.elapsedMs).toBeLessThan(3000);
  }, 10_000);

  test('GSTACK_PW_CLOSE_TIMEOUT_MS values that are not a positive number are ignored', () => {
    for (const bad of ['soon', '0', '-5']) {
      const r = runSetupProbe('close-hang', { GSTACK_PW_CLOSE_TIMEOUT_MS: bad }, 300);
      expect(r.status).not.toBe(0);
      expect(r.stage).toBe('close');
    }
  }, 10_000);
});
