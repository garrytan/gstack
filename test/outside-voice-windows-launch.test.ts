/**
 * Regression tests for Windows outside-voice Codex CLI launch (#5003) and
 * gstack-issue-links invoking gstack-issue-guard via runScriptSync (#4945).
 * Written to run on both POSIX and Windows CI (windows-scoped-tests).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { createRunner, isSafeUnquotedCodexModel } from '../lib/outside-voice-runner';
import { killProcessTree } from '../lib/process-tree';
import { BIN_DIR, runBashSync, runScriptSync } from '../lib/script-invocation';

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outside-voice-win-')));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const SELF_LOCATE = /# === gstack self-locate[^\n]*\n[\s\S]*?# === end gstack self-locate ===\n/;
const IS_WIN = process.platform === 'win32';
const BUN_FLAGS = bunIsolationArgs().join(' ');
const BUN_SHEBANG = '#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null';

/** Write an executable command shim usable by both POSIX exec and Windows CreateProcess. */
function writeCommandShim(dir: string, name: string, tsBody: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, `${name}.shim.ts`);
  fs.writeFileSync(script, tsBody);
  if (IS_WIN) {
    const cmd = path.join(dir, `${name}.cmd`);
    fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" ${BUN_FLAGS} "${script}" %*\r\n`);
    return cmd;
  }
  const exe = path.join(dir, name);
  fs.writeFileSync(exe, `${BUN_SHEBANG}\n${tsBody}`, { mode: 0o755 });
  return exe;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitForFile(file: string, timeoutMs = 5_000): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) {
      const content = fs.readFileSync(file, 'utf8').trim();
      if (content) return content;
    }
    await Bun.sleep(20);
  }
  return null;
}

async function waitUntilDead(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await Bun.sleep(25);
  }
  return !isAlive(pid);
}

function baseEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !/^(GSTACK_ROOT|GSTACK_CODEX_|CODEX_)/.test(k)) env[k] = v;
  }
  return { ...env, ...extra };
}

describe('fault 1: shared self-locate handles Windows drive-letter paths', () => {
  const probePath = path.join(BIN_DIR, 'gstack-codex-probe');
  const egressPath = path.join(BIN_DIR, 'gstack-egress-lib.sh');

  test('gstack-codex-probe and gstack-egress-lib.sh keep byte-identical self-locate blocks scoped to Windows shells', () => {
    const probeBlock = fs.readFileSync(probePath, 'utf8').match(SELF_LOCATE)?.[0];
    const egressBlock = fs.readFileSync(egressPath, 'utf8').match(SELF_LOCATE)?.[0];
    expect(probeBlock).toBeDefined();
    expect(probeBlock).toBe(egressBlock);
    expect(probeBlock).toContain('[A-Za-z]:/*)');
    expect(probeBlock).toContain('msys*|cygwin*|*:Windows_NT)');
  });

  test('self-locate treats C:/... as absolute on Windows shells and as relative (made absolute before cd) on POSIX', () => {
    const unrelatedCwd = fs.mkdtempSync(path.join(TMP, 'unrelated-'));
    if (IS_WIN) {
      const help = runScriptSync(probePath, ['help'], { cwd: unrelatedCwd, env: baseEnv(), encoding: 'utf8', timeout: 20_000, windowsHide: true });
      expect(help.status, help.stderr).toBe(0);
      expect(help.stdout).toContain('Usage: gstack-codex-probe');
      expect(help.stderr).not.toContain('cannot locate');

      const forwardEgress = egressPath.replace(/\\/g, '/');
      const forwardBin = BIN_DIR.replace(/\\/g, '/');
      const sourced = runBashSync(`. "${forwardEgress}" && printf '%s' "$_gstack_egress_lib_dir"`, { cwd: unrelatedCwd, env: baseEnv(), encoding: 'utf8', timeout: 20_000, windowsHide: true });
      expect(sourced.status, sourced.stderr).toBe(0);
      expect(sourced.stdout).toBe(forwardBin);
      return;
    }

    const driveRoot = fs.mkdtempSync(path.join(TMP, 'drive-'));
    const upperDir = path.join(driveRoot, 'C:', 'gstack', 'helpers');
    const lowerDir = path.join(driveRoot, 'd:', 'gstack', 'helpers');
    fs.mkdirSync(upperDir, { recursive: true });
    fs.mkdirSync(lowerDir, { recursive: true });
    fs.copyFileSync(probePath, path.join(upperDir, 'gstack-codex-probe'));
    fs.copyFileSync(egressPath, path.join(lowerDir, 'gstack-egress-lib.sh'));

    // Windows shell environment (OS=Windows_NT): drive-letter paths stay drive-rooted.
    const winEnv = baseEnv({ OS: 'Windows_NT' });
    const probeWin = runBashSync(`. 'C:/gstack/helpers/gstack-codex-probe' && printf '%s' "$_GSTACK_CODEX_BIN"`, { cwd: driveRoot, env: winEnv, encoding: 'utf8', timeout: 20_000 });
    expect(probeWin.status, probeWin.stderr).toBe(0);
    expect(probeWin.stdout).toBe('C:/gstack/helpers');

    const egressWin = runBashSync(`. 'd:/gstack/helpers/gstack-egress-lib.sh' && printf '%s' "$_gstack_egress_lib_dir"`, { cwd: driveRoot, env: winEnv, encoding: 'utf8', timeout: 20_000 });
    expect(egressWin.status, egressWin.stderr).toBe(0);
    expect(egressWin.stdout).toBe('d:/gstack/helpers');

    // Native POSIX shell: a literal relative C:/ directory resolves against PWD and stays valid after cd.
    const posixEnv = baseEnv();
    delete posixEnv.OS;
    delete posixEnv.OSTYPE;
    const probePosix = runBashSync(
      `. 'C:/gstack/helpers/gstack-codex-probe' && cd "${unrelatedCwd}" && [ -f "$_GSTACK_CODEX_BIN/gstack-codex-probe" ] && printf '%s' "$_GSTACK_CODEX_BIN"`,
      { cwd: driveRoot, env: posixEnv, encoding: 'utf8', timeout: 20_000 },
    );
    expect(probePosix.status, probePosix.stderr).toBe(0);
    expect(probePosix.stdout).toBe(upperDir);

    const egressPosix = runBashSync(
      `. 'd:/gstack/helpers/gstack-egress-lib.sh' && cd "${unrelatedCwd}" && [ -f "$_gstack_egress_lib_dir/gstack-egress-lib.sh" ] && printf '%s' "$_gstack_egress_lib_dir"`,
      { cwd: driveRoot, env: posixEnv, encoding: 'utf8', timeout: 20_000 },
    );
    expect(egressPosix.status, egressPosix.stderr).toBe(0);
    expect(egressPosix.stdout).toBe(lowerDir);
  });
});

describe('faults 2 & 3: CodexCliRunner probe invocation and unquoted -c arguments', () => {
  test('isSafeUnquotedCodexModel accepts real model IDs and rejects TOML literals and special characters', () => {
    for (const ok of ['gpt-6-astra', 'gpt-5.4', 'gpt-6.2-astra', 'openai/gpt-6.2-astra', 'o3', 'o4-mini', 'ft:gpt-4o:org::id', 'claude-opus-5-5']) {
      expect(isSafeUnquotedCodexModel(ok), ok).toBe(true);
    }
    for (const bad of ['true', 'false', 'inf', '-inf', 'nan', '42', '4.1', '0x10', '2026-04-01', '12:34:56', '"gpt-6"', "'gpt-6'", 'gpt-6 & calc', 'gpt 6', 'gpt-6|x', '', 'a'.repeat(101)]) {
      expect(isSafeUnquotedCodexModel(bad), bad).toBe(false);
    }
  });

  test('runs the real probe through runScriptSync and passes unquoted -c values without embedded quotes', async () => {
    const dir = fs.mkdtempSync(path.join(TMP, 'codex-run-'));
    const fakeBin = path.join(dir, 'fake');
    const codexHome = path.join(dir, 'codex-home');
    const state = path.join(dir, 'state');
    const argsSink = path.join(dir, 'args.json');
    const promptFile = path.join(dir, 'prompt.md');
    const outFile = path.join(dir, 'out', 'review.md');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(codexHome, 'config.toml'), 'model = "gpt-test-model"\n');
    fs.writeFileSync(promptFile, 'Review this diff.\n');

    writeCommandShim(fakeBin, 'codex', `
import * as fs from 'node:fs';
const args = process.argv.slice(2);
const outIdx = args.indexOf('-o');
const out = outIdx >= 0 ? args[outIdx + 1] : undefined;
await Bun.stdin.text();
if (process.env.ARGS_SINK) fs.writeFileSync(process.env.ARGS_SINK, JSON.stringify(args));
if (out) fs.writeFileSync(out, 'No findings.\\nRecommendation: ship as-is because nothing fails.\\nVERDICT: CLEAN\\n');
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 4 } }));
`);

    const env = baseEnv({
      PATH: [fakeBin, path.dirname(process.execPath), process.env.PATH ?? ''].join(path.delimiter),
      CODEX_HOME: codexHome,
      GSTACK_STATE_ROOT: state,
      ARGS_SINK: argsSink,
    });
    const result = await createRunner('codex-cli').run({
      promptFile, outFile, timeoutMs: 30_000, cwd: dir, gate: 'review', effort: 'medium', env, binDir: BIN_DIR,
    });
    expect(result.status, result.detail).toBe('completed');
    expect(result.model).toBe('gpt-test-model');
    expect(result.exit).toBe(0);
    const args = JSON.parse(fs.readFileSync(argsSink, 'utf8')) as string[];
    expect(args).toContain('model=gpt-test-model');
    expect(args).toContain('skills.include_instructions=false');
    expect(args).toContain('model_reasoning_effort=medium');
    expect(args).toContain('web_search=cached');
    expect(args.some(a => a.includes('"'))).toBe(false);
  });

  test('rejects unsafe CODEX_SEL, CODEX_SANDBOX, and CODEX_EFFORT before spawning codex', async () => {
    const dir = fs.mkdtempSync(path.join(TMP, 'codex-reject-'));
    const fakeBin = path.join(dir, 'fake');
    const stubBin = path.join(dir, 'stub');
    const calledFlag = path.join(dir, 'codex-called');
    const promptFile = path.join(dir, 'prompt.md');
    fs.mkdirSync(stubBin, { recursive: true });
    fs.writeFileSync(promptFile, 'Review this diff.\n');

    writeCommandShim(fakeBin, 'codex', `
import * as fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(calledFlag)}, '1');
`);
    fs.writeFileSync(path.join(stubBin, 'gstack-codex-probe'), `${BUN_SHEBANG}
const cmd = process.argv[2];
if (cmd === 'select-model') {
  console.log('CODEX_SEL: ' + (process.env.STUB_SEL ?? 'gpt-test-model'));
  console.log('CODEX_SANDBOX: ' + (process.env.STUB_SANDBOX ?? 'read-only'));
} else if (cmd === 'check-effort') {
  console.log('CODEX_EFFORT: ' + (process.env.STUB_EFFORT ?? 'high'));
}
`, { mode: 0o755 });

    const runWith = (extra: Record<string, string>, effort?: string) => createRunner('codex-cli').run({
      promptFile,
      outFile: path.join(dir, 'out.md'),
      timeoutMs: 15_000,
      cwd: dir,
      gate: 'review',
      effort,
      binDir: stubBin,
      env: baseEnv({ PATH: [fakeBin, path.dirname(process.execPath), process.env.PATH ?? ''].join(path.delimiter), ...extra }),
    });

    const quotedModel = await runWith({ STUB_SEL: '"gpt-6"' });
    expect([quotedModel.status, quotedModel.reason]).toEqual(['unavailable', 'model_unselected']);
    expect(quotedModel.detail).toContain('unsafe model id');

    const metaModel = await runWith({ STUB_SEL: 'gpt-6 & calc' });
    expect([metaModel.status, metaModel.reason]).toEqual(['unavailable', 'model_unselected']);
    expect(metaModel.detail).toContain('unsafe model id');

    const badSandbox = await runWith({ STUB_SANDBOX: 'read-only & calc' });
    expect([badSandbox.status, badSandbox.reason]).toEqual(['unavailable', 'model_unselected']);
    expect(badSandbox.detail).toContain('unsupported sandbox');

    const badEffort = await runWith({ STUB_EFFORT: 'true' }, 'high');
    expect([badEffort.status, badEffort.reason]).toEqual(['failed', 'effort_invalid']);
    expect(badEffort.detail).toContain('unsupported effort');

    expect(fs.existsSync(calledFlag)).toBe(false);
  });

  test('passes TOML-scalar custom provider model IDs (e.g. 4.1) via --model without embedded quotes', async () => {
    const dir = fs.mkdtempSync(path.join(TMP, 'codex-scalar-model-'));
    const fakeBin = path.join(dir, 'fake');
    const stubBin = path.join(dir, 'stub');
    const argsSink = path.join(dir, 'args.json');
    const promptFile = path.join(dir, 'prompt.md');
    fs.mkdirSync(stubBin, { recursive: true });
    fs.writeFileSync(promptFile, 'Review this diff.\n');

    writeCommandShim(fakeBin, 'codex', `
import * as fs from 'node:fs';
const args = process.argv.slice(2);
const outIdx = args.indexOf('-o');
const out = outIdx >= 0 ? args[outIdx + 1] : undefined;
await Bun.stdin.text();
if (process.env.ARGS_SINK) fs.writeFileSync(process.env.ARGS_SINK, JSON.stringify(args));
if (out) fs.writeFileSync(out, 'No findings.\\nRecommendation: ship as-is because nothing fails.\\nVERDICT: CLEAN\\n');
`);
    fs.writeFileSync(path.join(stubBin, 'gstack-codex-probe'), `${BUN_SHEBANG}
console.log('CODEX_SEL: ' + (process.env.STUB_SEL ?? '4.1'));
console.log('CODEX_SANDBOX: read-only');
`, { mode: 0o755 });

    for (const scalarId of ['4.1', '2026-04-01']) {
      const result = await createRunner('codex-cli').run({
        promptFile,
        outFile: path.join(dir, `out-${scalarId}.md`),
        timeoutMs: 15_000,
        cwd: dir,
        gate: 'review',
        binDir: stubBin,
        env: baseEnv({
          PATH: [fakeBin, path.dirname(process.execPath), process.env.PATH ?? ''].join(path.delimiter),
          ARGS_SINK: argsSink,
          STUB_SEL: scalarId,
        }),
      });
      expect(result.status, result.detail).toBe('completed');
      expect(result.model).toBe(scalarId);
      const args = JSON.parse(fs.readFileSync(argsSink, 'utf8')) as string[];
      const flagIdx = args.indexOf('--model');
      expect(flagIdx).toBeGreaterThan(-1);
      expect(args[flagIdx + 1]).toBe(scalarId);
      expect(args.some(a => a.startsWith('model='))).toBe(false);
      expect(args.some(a => a.includes('"'))).toBe(false);
    }
  });
});

describe('fault 4: shared killProcessTree and CodexCliRunner timeout/cancel', () => {
  const spawnSleeper = (detached = false) => spawn(
    process.execPath,
    [...bunIsolationArgs(), '-e', 'setInterval(() => {}, 1000)'],
    { stdio: 'ignore', detached, windowsHide: true },
  );

  const writeFakeTaskkill = (dir: string, name: string, tsBody: string) => {
    const script = path.join(dir, `${name}.ts`);
    fs.writeFileSync(script, tsBody);
    return { taskkillBin: process.execPath, taskkillArgsPrefix: [...bunIsolationArgs(), script] };
  };

  test('win32 path invokes taskkill /PID <pid> /T /F and terminates the target cleanly', async () => {
    const dir = fs.mkdtempSync(path.join(TMP, 'tk-ok-'));
    const argsFile = path.join(dir, 'tk-args.json');
    const fakeTk = writeFakeTaskkill(dir, 'taskkill', `
import * as fs from 'node:fs';
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(args));
const pid = Number(args[args.indexOf('/PID') + 1]);
try { process.kill(pid, 'SIGKILL'); } catch {}
`);
    const child = spawnSleeper();
    const failures: string[] = [];
    try {
      killProcessTree(child, {
        platform: 'win32',
        ...fakeTk,
        taskkillTimeoutMs: 5_000,
        onTaskkillFailure: (msg) => failures.push(msg),
      });
      expect(await waitUntilDead(child.pid!)).toBe(true);
      const recorded = await waitForFile(argsFile);
      expect(JSON.parse(recorded!)).toEqual(['/PID', String(child.pid), '/T', '/F']);
      expect(failures).toEqual([]);
    } finally {
      try { child.kill('SIGKILL'); } catch {}
    }
  });

  test('win32 path preserves taskkill stderr diagnostics on non-zero exit and falls back to child.kill()', async () => {
    const dir = fs.mkdtempSync(path.join(TMP, 'tk-fail-'));
    const fakeTk = writeFakeTaskkill(dir, 'taskkill-fail', `
console.error('ERROR: Access is denied.');
process.exit(1);
`);
    const child = spawnSleeper();
    const failures: string[] = [];
    try {
      killProcessTree(child, {
        platform: 'win32',
        ...fakeTk,
        taskkillTimeoutMs: 5_000,
        onTaskkillFailure: (msg) => failures.push(msg),
      });
      expect(await waitUntilDead(child.pid!)).toBe(true);
      expect(failures).toHaveLength(1);
      expect(failures[0]).toContain(`taskkill /PID ${child.pid} /T /F exited 1`);
      expect(failures[0]).toContain('ERROR: Access is denied.');
    } finally {
      try { child.kill('SIGKILL'); } catch {}
    }
  });

  test('win32 path reports spawn errors and timeouts and still terminates the child', async () => {
    const dir = fs.mkdtempSync(path.join(TMP, 'tk-err-'));
    const missingChild = spawnSleeper();
    const missingFailures: string[] = [];
    try {
      killProcessTree(missingChild, {
        platform: 'win32',
        taskkillBin: path.join(dir, 'no-such-taskkill'),
        taskkillTimeoutMs: 5_000,
        onTaskkillFailure: (msg) => missingFailures.push(msg),
      });
      expect(await waitUntilDead(missingChild.pid!)).toBe(true);
      expect(missingFailures).toHaveLength(1);
      expect(missingFailures[0]).toContain('failed');
    } finally {
      try { missingChild.kill('SIGKILL'); } catch {}
    }

    const slowTk = writeFakeTaskkill(dir, 'slow-taskkill', `
console.error('still working');
setInterval(() => {}, 1000);
`);
    const slowChild = spawnSleeper();
    const slowFailures: string[] = [];
    try {
      killProcessTree(slowChild, {
        platform: 'win32',
        ...slowTk,
        taskkillTimeoutMs: 150,
        onTaskkillFailure: (msg) => slowFailures.push(msg),
      });
      expect(await waitUntilDead(slowChild.pid!)).toBe(true);
      expect(slowFailures).toHaveLength(1);
      expect(slowFailures[0]).toContain('timed out after 150ms');
    } finally {
      try { slowChild.kill('SIGKILL'); } catch {}
    }
  });

  test('win32 path suppresses exit 128 diagnostics when the target has already exited', async () => {
    const dir = fs.mkdtempSync(path.join(TMP, 'tk-128-'));
    const tk128 = writeFakeTaskkill(dir, 'taskkill-128', `
console.error('ERROR: The process was not found.');
process.exit(128);
`);
    const failures: string[] = [];
    let killed = false;
    killProcessTree({ pid: 999_999, exitCode: 0, kill: () => { killed = true; } }, {
      platform: 'win32',
      ...tk128,
      taskkillTimeoutMs: 5_000,
      onTaskkillFailure: (msg) => failures.push(msg),
    });
    const deadline = Date.now() + 5_000;
    while (!killed && Date.now() < deadline) await Bun.sleep(20);
    expect(killed).toBe(true);
    expect(failures).toEqual([]);
  });

  test('CodexCliRunner timeout and cancel terminate the child (and descendants on win32)', async () => {
    const dir = fs.mkdtempSync(path.join(TMP, 'codex-kill-'));
    const fakeBin = path.join(dir, 'fake');
    const stubBin = path.join(dir, 'stub');
    const promptFile = path.join(dir, 'prompt.md');
    fs.mkdirSync(stubBin, { recursive: true });
    fs.writeFileSync(promptFile, 'Review this diff.\n');
    fs.writeFileSync(path.join(stubBin, 'gstack-codex-probe'), `${BUN_SHEBANG}
console.log('CODEX_SEL: gpt-test-model');
console.log('CODEX_SANDBOX: read-only');
`, { mode: 0o755 });

    writeCommandShim(fakeBin, 'codex', `
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
await Bun.stdin.text();
const grandchild = spawn(process.execPath, [...${JSON.stringify(bunIsolationArgs())}, '-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
if (process.env.CHILD_PID_FILE) fs.writeFileSync(process.env.CHILD_PID_FILE, String(process.pid));
if (process.env.GRANDCHILD_PID_FILE && grandchild.pid) fs.writeFileSync(process.env.GRANDCHILD_PID_FILE, String(grandchild.pid));
setInterval(() => {}, 1000);
`);

    for (const mode of ['timeout', 'cancel'] as const) {
      const childPidFile = path.join(dir, `${mode}-child.pid`);
      const grandchildPidFile = path.join(dir, `${mode}-grandchild.pid`);
      const env = baseEnv({
        PATH: [fakeBin, path.dirname(process.execPath), process.env.PATH ?? ''].join(path.delimiter),
        CHILD_PID_FILE: childPidFile,
        GRANDCHILD_PID_FILE: grandchildPidFile,
      });
      const runner = createRunner('codex-cli');
      const pending = runner.run({
        promptFile,
        outFile: path.join(dir, `${mode}-out.md`),
        timeoutMs: mode === 'timeout' ? 1_200 : 30_000,
        cwd: dir,
        gate: 'review',
        binDir: stubBin,
        env,
      });
      const grandchildRaw = await waitForFile(grandchildPidFile, 8_000);
      expect(grandchildRaw, `${mode}: grandchild pid was not written`).not.toBeNull();
      const childPid = Number(fs.readFileSync(childPidFile, 'utf8').trim());
      const grandchildPid = Number(grandchildRaw);
      try {
        if (mode === 'cancel') runner.cancel();
        const result = await pending;
        expect(result.status).toBe(mode === 'timeout' ? 'timeout' : 'cancelled');
        if (mode === 'timeout') expect(result.exit).toBe(124);
        expect(await waitUntilDead(childPid)).toBe(true);
        if (IS_WIN) expect(await waitUntilDead(grandchildPid)).toBe(true);
      } finally {
        try { process.kill(grandchildPid, 'SIGKILL'); } catch {}
        try { process.kill(childPid, 'SIGKILL'); } catch {}
      }
    }
  });

  test('CodexCliRunner cancel() escalates to SIGKILL when the child traps SIGTERM', async () => {
    const dir = fs.mkdtempSync(path.join(TMP, 'codex-sigterm-trap-'));
    const fakeBin = path.join(dir, 'fake');
    const stubBin = path.join(dir, 'stub');
    const promptFile = path.join(dir, 'prompt.md');
    const childPidFile = path.join(dir, 'child.pid');
    fs.mkdirSync(stubBin, { recursive: true });
    fs.writeFileSync(promptFile, 'Review this diff.\n');
    fs.writeFileSync(path.join(stubBin, 'gstack-codex-probe'), `${BUN_SHEBANG}
console.log('CODEX_SEL: gpt-test-model');
console.log('CODEX_SANDBOX: read-only');
`, { mode: 0o755 });

    writeCommandShim(fakeBin, 'codex', `
import * as fs from 'node:fs';
process.on('SIGTERM', () => {});
await Bun.stdin.text();
if (process.env.CHILD_PID_FILE) fs.writeFileSync(process.env.CHILD_PID_FILE, String(process.pid));
setInterval(() => {}, 1000);
`);

    const runner = createRunner('codex-cli');
    const pending = runner.run({
      promptFile,
      outFile: path.join(dir, 'out.md'),
      timeoutMs: 30_000,
      killGraceMs: 250,
      cwd: dir,
      gate: 'review',
      binDir: stubBin,
      env: baseEnv({
        PATH: [fakeBin, path.dirname(process.execPath), process.env.PATH ?? ''].join(path.delimiter),
        CHILD_PID_FILE: childPidFile,
      }),
    });
    const childRaw = await waitForFile(childPidFile, 8_000);
    expect(childRaw, 'child pid was not written').not.toBeNull();
    const childPid = Number(childRaw);
    try {
      runner.cancel();
      const result = await pending;
      expect(result.status).toBe('cancelled');
      expect(await waitUntilDead(childPid, 5_000)).toBe(true);
    } finally {
      try { process.kill(childPid, 'SIGKILL'); } catch {}
    }
  });

  test('gstack-outside-voice fails closed before spawning codex when Windows job supervision cannot initialize', () => {
    const dir = fs.mkdtempSync(path.join(TMP, 'ov-job-fail-'));
    const fakeBin = path.join(dir, 'fake');
    const state = path.join(dir, 'state');
    const promptFile = path.join(dir, 'prompt.md');
    const outFile = path.join(dir, 'out.md');
    const calledFlag = path.join(dir, 'codex-called');
    const preload = path.join(dir, 'fail-job.ts');
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(promptFile, 'Review this diff.\n');
    fs.writeFileSync(preload, `
Object.defineProperty(process, 'platform', { value: 'win32' });
Object.defineProperty(process, 'pid', { value: 0 });
`);
    writeCommandShim(fakeBin, 'codex', `
import * as fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(calledFlag)}, '1');
`);

    const cli = path.join(BIN_DIR, 'gstack-outside-voice');
    const res = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), '--preload', preload, cli, 'run', '--runner', 'codex-cli', '--prompt', promptFile, '--out', outFile, '--cwd', dir, '--timeout-ms', '10000'],
      {
        cwd: dir,
        env: baseEnv({
          PATH: [fakeBin, path.dirname(process.execPath), process.env.PATH ?? ''].join(path.delimiter),
          GSTACK_STATE_ROOT: state,
        }),
        encoding: 'utf8',
        timeout: 20_000,
        windowsHide: true,
      },
    );
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('OUTSIDE_STATUS: unavailable reason=supervision_failed');
    const meta = JSON.parse(fs.readFileSync(`${outFile}.meta.json`, 'utf8'));
    expect(meta).toMatchObject({ status: 'unavailable', reason: 'supervision_failed', runner: 'codex-cli' });
    expect(meta.detail).toContain('Codex CLI Windows process supervision');
    expect(meta.detail).not.toContain('Claude Code');
    expect(fs.existsSync(calledFlag)).toBe(false);
  });

  test('CodexCliRunner reports timeout even when a SIGTERM handler exits 0 after deadline fires', async () => {
    const dir = fs.mkdtempSync(path.join(TMP, 'codex-timeout-exit0-'));
    const fakeBin = path.join(dir, 'fake');
    const stubBin = path.join(dir, 'stub');
    const promptFile = path.join(dir, 'prompt.md');
    fs.mkdirSync(stubBin, { recursive: true });
    fs.writeFileSync(promptFile, 'Review this diff.\n');
    fs.writeFileSync(path.join(stubBin, 'gstack-codex-probe'), `${BUN_SHEBANG}
console.log('CODEX_SEL: gpt-test-model');
console.log('CODEX_SANDBOX: read-only');
`, { mode: 0o755 });

    writeCommandShim(fakeBin, 'codex', `
import * as fs from 'node:fs';
const args = process.argv.slice(2);
const out = args[args.indexOf('-o') + 1];
process.on('SIGTERM', () => {
  if (out) fs.writeFileSync(out, 'No findings.\\nRecommendation: ship as-is because nothing fails.\\nVERDICT: CLEAN\\n');
  process.exit(0);
});
await Bun.stdin.text();
setInterval(() => {}, 1000);
`);

    const result = await createRunner('codex-cli').run({
      promptFile,
      outFile: path.join(dir, 'out.md'),
      timeoutMs: 400,
      cwd: dir,
      gate: 'review',
      binDir: stubBin,
      env: baseEnv({ PATH: [fakeBin, path.dirname(process.execPath), process.env.PATH ?? ''].join(path.delimiter) }),
    });
    expect(result.status).toBe('timeout');
    expect(result.exit).toBe(124);
  });

  test.skipIf(!IS_WIN)('killProcessTree resolves System32 taskkill.exe and ignores a decoy taskkill.exe on runner PATH', async () => {
    const dir = fs.mkdtempSync(path.join(TMP, 'ov-tk-path-'));
    const decoyDir = path.join(dir, 'decoy');
    const fakeBin = path.join(dir, 'fake');
    const stubBin = path.join(dir, 'stub');
    const promptFile = path.join(dir, 'prompt.md');
    const grandchildPidFile = path.join(dir, 'grandchild.pid');
    fs.mkdirSync(decoyDir, { recursive: true });
    fs.mkdirSync(stubBin, { recursive: true });
    fs.writeFileSync(promptFile, 'Review this diff.\n');
    fs.writeFileSync(path.join(stubBin, 'gstack-codex-probe'), `${BUN_SHEBANG}
console.log('CODEX_SEL: gpt-test-model');
console.log('CODEX_SANDBOX: read-only');
`, { mode: 0o755 });

    const winDir = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    const decoySrc = ['whoami.exe', 'hostname.exe', 'find.exe']
      .map(name => path.join(winDir, 'System32', name))
      .find(candidate => fs.existsSync(candidate));
    expect(decoySrc).toBeDefined();
    fs.copyFileSync(decoySrc!, path.join(decoyDir, 'taskkill.exe'));

    writeCommandShim(fakeBin, 'codex', `
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
await Bun.stdin.text();
const grandchild = spawn(process.execPath, [...${JSON.stringify(bunIsolationArgs())}, '-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
if (process.env.GRANDCHILD_PID_FILE && grandchild.pid) fs.writeFileSync(process.env.GRANDCHILD_PID_FILE, String(grandchild.pid));
setInterval(() => {}, 1000);
`);

    const runner = createRunner('codex-cli');
    const pending = runner.run({
      promptFile,
      outFile: path.join(dir, 'out.md'),
      timeoutMs: 1_500,
      cwd: dir,
      gate: 'review',
      binDir: stubBin,
      env: baseEnv({
        PATH: [decoyDir, fakeBin, path.dirname(process.execPath), process.env.PATH ?? ''].join(path.delimiter),
        GRANDCHILD_PID_FILE: grandchildPidFile,
      }),
    });
    const grandchildRaw = await waitForFile(grandchildPidFile, 8_000);
    expect(grandchildRaw).not.toBeNull();
    const grandchildPid = Number(grandchildRaw);
    try {
      const result = await pending;
      expect(result.status).toBe('timeout');
      expect(await waitUntilDead(grandchildPid, 5_000)).toBe(true);
    } finally {
      try { process.kill(grandchildPid, 'SIGKILL'); } catch {}
    }
  });

  test.skipIf(!IS_WIN)('gstack-outside-voice Windows job containment reaps escaped descendants when codex exits early while preserving siblings', async () => {
    const dir = fs.mkdtempSync(path.join(TMP, 'ov-job-escaped-'));
    const fakeBin = path.join(dir, 'fake');
    const codexHome = path.join(dir, 'codex-home');
    const state = path.join(dir, 'state');
    const promptFile = path.join(dir, 'prompt.md');
    const outFile = path.join(dir, 'out.md');
    const grandchildPidFile = path.join(dir, 'grandchild.pid');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(codexHome, 'config.toml'), 'model = "gpt-test-model"\n');
    fs.writeFileSync(promptFile, 'Review this diff.\n');

    writeCommandShim(fakeBin, 'codex', `
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
const args = process.argv.slice(2);
const out = args[args.indexOf('-o') + 1];
await Bun.stdin.text();
const grandchild = spawn(process.execPath, [...${JSON.stringify(bunIsolationArgs())}, '-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
if (process.env.GRANDCHILD_PID_FILE && grandchild.pid) fs.writeFileSync(process.env.GRANDCHILD_PID_FILE, String(grandchild.pid));
if (out) fs.writeFileSync(out, 'No findings.\\nRecommendation: ship as-is because nothing fails.\\nVERDICT: CLEAN\\n');
process.exit(0);
`);

    const sibling = spawnSleeper();
    const cli = path.join(BIN_DIR, 'gstack-outside-voice');
    try {
      const res = spawnSync(
        process.execPath,
        [...bunIsolationArgs(), cli, 'run', '--runner', 'codex-cli', '--prompt', promptFile, '--out', outFile, '--cwd', dir, '--timeout-ms', '20000'],
        {
          cwd: dir,
          env: baseEnv({
            PATH: [fakeBin, path.dirname(process.execPath), process.env.PATH ?? ''].join(path.delimiter),
            CODEX_HOME: codexHome,
            GSTACK_STATE_ROOT: state,
            GRANDCHILD_PID_FILE: grandchildPidFile,
          }),
          encoding: 'utf8',
          timeout: 30_000,
          windowsHide: true,
        },
      );
      expect(res.status, res.stderr).toBe(0);
      expect(fs.existsSync(grandchildPidFile)).toBe(true);
      const grandchildPid = Number(fs.readFileSync(grandchildPidFile, 'utf8').trim());
      try {
        expect(await waitUntilDead(grandchildPid, 5_000)).toBe(true);
      } finally {
        try { process.kill(grandchildPid, 'SIGKILL'); } catch {}
      }
      expect(isAlive(sibling.pid!)).toBe(true);
    } finally {
      try { sibling.kill('SIGKILL'); } catch {}
    }
  });
});

describe('part B (#4945): gstack-issue-links runs gstack-issue-guard via runScriptSync', () => {
  test('preserves Fixes #42 instead of downgrading to Refs on every platform', () => {
    const dir = fs.mkdtempSync(path.join(TMP, 'issue-links-'));
    const repo = path.join(dir, 'repo');
    const fakeBin = path.join(dir, 'fake-gh');
    fs.mkdirSync(repo, { recursive: true });
    writeCommandShim(fakeBin, 'gh', `
const args = process.argv.slice(2);
if (args[0] === 'issue' && args[1] === 'view' && args[2] === '42') {
  console.log(JSON.stringify({ title: 'Windows launch fix', body: 'Details', comments: [] }));
  process.exit(0);
}
process.exit(1);
`);
    const git = (...a: string[]) => {
      const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...a], { cwd: repo, encoding: 'utf8', timeout: 30_000, windowsHide: true });
      expect(r.status, r.stderr).toBe(0);
    };
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'fix-branch');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'fixed\n');
    git('add', '.');
    git('commit', '-qm', 'fix: keep closing link\n\nFixes #42\n');

    const env = baseEnv({
      PATH: [fakeBin, path.dirname(process.execPath), process.env.PATH ?? ''].join(path.delimiter),
    });
    const res = runScriptSync(path.join(BIN_DIR, 'gstack-issue-links'), ['--base', 'main', '--no-auto-links'], {
      cwd: repo, env, encoding: 'utf8', timeout: 30_000, windowsHide: true,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout.trim()).toBe('Fixes #42');
  });
});
