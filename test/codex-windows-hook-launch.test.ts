/**
 * Native Windows Codex hook launcher tests: verifies that setup generates a
 * human-readable, auditable PowerShell commandWindows string (no base64
 * -EncodedCommand), escapes spaces and metacharacters (including Unicode
 * single-quote delimiters), rejects unsafe paths and WSL launchers, updates
 * existing hooks.json entries in place, and executes real hooks through
 * PowerShell + Git Bash on native Windows.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runScriptSync } from '../lib/script-invocation';

const ROOT = path.resolve(import.meta.dir, '..');
const SETUP_SRC = fs.readFileSync(path.join(ROOT, 'setup'), 'utf8').replace(/\r\n/g, '\n');

function extractSetupFn(name: string): string {
  const start = SETUP_SRC.indexOf(name + '() {\n');
  if (start < 0) throw new Error('setup no longer defines ' + name + '()');
  const end = SETUP_SRC.indexOf('\n}\n', start);
  if (end < 0) throw new Error('setup function ' + name + '() has no closing brace');
  return SETUP_SRC.slice(start, end + 3);
}

const LAUNCHER_FN = extractSetupFn('_codex_windows_hook_command');
const GATE_FN = extractSetupFn('_codex_hook_gate');
const BUN_CONFIG_LINE = 'GSTACK_BUN_CONFIG=/dev/null; case "${OSTYPE:-}" in msys*|cygwin*) if command -v cygpath >/dev/null 2>&1; then GSTACK_BUN_CONFIG=NUL; fi ;; esac';

let dir = '';
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-codex-win-launch-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function runBashFile(lines: string[], opts: SpawnSyncOptionsWithStringEncoding) {
  const scriptPath = path.join(dir, 'run-' + Math.random().toString(36).slice(2) + '.sh');
  fs.writeFileSync(scriptPath, ['#!/usr/bin/env bash', ...lines, ''].join('\n'), { mode: 0o700 });
  return runScriptSync(scriptPath, [], opts);
}

function runLauncher(bashPath: string, hookPath: string, shellBin = '', cwd = dir, bunBin = '') {
  return runBashFile(
    [
      'set -euo pipefail',
      BUN_CONFIG_LINE,
      LAUNCHER_FN,
      '_codex_windows_hook_command "$TEST_BASH_PATH" "$TEST_HOOK_PATH" "$TEST_SHELL_BIN" "$TEST_BUN_BIN"',
    ],
    {
      cwd,
      env: {
        ...process.env,
        TEST_BASH_PATH: bashPath,
        TEST_HOOK_PATH: hookPath,
        TEST_SHELL_BIN: shellBin,
        TEST_BUN_BIN: bunBin,
      },
      encoding: 'utf8',
      timeout: 30_000,
    },
  );
}

/** Build a copied Codex runtime root (like Windows setup) with .source-path and NO review/SKILL.md inside the runtime root. */
function makeCopiedCodexRuntime(codexHome: string): string {
  const runtimeRoot = path.join(codexHome, 'skills', 'gstack');
  for (const rel of ['lib', path.join('hosts', 'codex', 'hooks'), path.join('hosts', 'claude', 'hooks'), path.join('careful', 'bin'), path.join('freeze', 'bin')]) {
    fs.cpSync(path.join(ROOT, rel), path.join(runtimeRoot, rel), { recursive: true });
  }
  fs.mkdirSync(path.join(runtimeRoot, 'bin'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'bin', 'gstack-session-kind'), path.join(runtimeRoot, 'bin', 'gstack-session-kind'));
  fs.writeFileSync(path.join(runtimeRoot, '.source-path'), ROOT.replaceAll('\\', '/') + '\n');
  const reviewSkillDir = path.join(codexHome, 'skills', 'gstack-review');
  fs.mkdirSync(reviewSkillDir, { recursive: true });
  fs.writeFileSync(
    path.join(reviewSkillDir, 'SKILL.md'),
    '---\nname: review\ndescription: Pre-landing PR review\n---\n# Review\n',
  );
  fs.writeFileSync(path.join(reviewSkillDir, '.gstack-owned'), '');
  return runtimeRoot;
}

const BLOCKED_ROLLOUT_LINES = fs
  .readFileSync(path.join(ROOT, 'test', 'fixtures', 'skill-contract', 'codex', 'exec-read-blocked.jsonl'), 'utf8')
  .trimEnd()
  .split('\n');
const AT_FIRST_STOP_ROLLOUT =
  BLOCKED_ROLLOUT_LINES.slice(0, BLOCKED_ROLLOUT_LINES.findIndex((l) => l.includes('<hook_prompt'))).join('\n') + '\n';

describe('Codex native Windows commandWindows launcher (readable PowerShell)', () => {
  test.skipIf(process.platform === 'win32')('promotes Git for Windows usr/bin/bash.exe to bin/bash.exe wrapper with plain readable PowerShell', () => {
    const gitRoot = path.join(dir, 'C:', 'Program Files', 'Git');
    fs.mkdirSync(path.join(gitRoot, 'usr', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(gitRoot, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(gitRoot, 'usr', 'bin', 'bash.exe'), '');
    fs.writeFileSync(path.join(gitRoot, 'bin', 'bash.exe'), '');

    const r = runLauncher(
      'C:/Program Files/Git/usr/bin/bash',
      'C:/Users/Jane Doe/.codex/skills/gstack/hosts/codex/hooks/codex-skill-route-hook',
      'C:/Program Files/Git/usr/bin',
      dir,
    );
    expect(r.status, r.stderr).toBe(0);
    const cmd = r.stdout.trim();
    expect(cmd).toBe(
      "& 'C:/Program Files/Git/bin/bash.exe' --noprofile --norc -- 'C:/Users/Jane Doe/.codex/skills/gstack/hosts/codex/hooks/codex-skill-route-hook'",
    );
    expect(cmd).not.toMatch(/-EncodedCommand|-enc\b|powershell\.exe/i);
  });

  test.skipIf(process.platform === 'win32')('prepends shell_bin to PATH in readable PowerShell for standalone MSYS2/Cygwin bash without wrapper', () => {
    const msysUsrBin = path.join(dir, 'C:', 'msys64', 'usr', 'bin');
    fs.mkdirSync(msysUsrBin, { recursive: true });
    fs.writeFileSync(path.join(msysUsrBin, 'bash.exe'), '');

    const r = runLauncher(
      'C:/msys64/usr/bin/bash.exe',
      'C:/Users/Jane Doe/.codex/skills/gstack/hosts/codex/hooks/codex-freeze-hook',
      'C:/msys64/usr/bin',
      dir,
    );
    expect(r.status, r.stderr).toBe(0);
    const cmd = r.stdout.trim();
    expect(cmd).toBe(
      "$env:PATH = 'C:/msys64/usr/bin;' + $env:PATH; & 'C:/msys64/usr/bin/bash.exe' --noprofile --norc -- 'C:/Users/Jane Doe/.codex/skills/gstack/hosts/codex/hooks/codex-freeze-hook'",
    );
    expect(cmd).not.toMatch(/-EncodedCommand|-enc\b|powershell\.exe/i);
  });

  test.skipIf(process.platform === 'win32')('doubles ASCII and Unicode single-quote delimiters and keeps metacharacters literal', () => {
    const gitRoot = path.join(dir, 'C:', 'Program Files', 'Git');
    fs.mkdirSync(path.join(gitRoot, 'usr', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(gitRoot, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(gitRoot, 'usr', 'bin', 'bash.exe'), '');
    fs.writeFileSync(path.join(gitRoot, 'bin', 'bash.exe'), '');

    const hostile = "C:/Users/hook %PATH% & O'Brien \u2018L\u2019 \u201aB\u201b $(calc) `n (2)/hosts/codex/hooks/codex-skill-route-hook";
    const r = runLauncher('C:/Program Files/Git/bin/bash.exe', hostile, '', dir);
    expect(r.status, r.stderr).toBe(0);
    const cmd = r.stdout.trim();
    expect(cmd).toBe(
      "& 'C:/Program Files/Git/bin/bash.exe' --noprofile --norc -- 'C:/Users/hook %PATH% & O''Brien \u2018\u2018L\u2019\u2019 \u201a\u201aB\u201b\u201b $(calc) `n (2)/hosts/codex/hooks/codex-skill-route-hook'",
    );
  });

  test.skipIf(process.platform === 'win32')('rejects WSL launchers, relative paths, double quotes, control characters, and missing executables', () => {
    const gitRoot = path.join(dir, 'C:', 'Program Files', 'Git');
    fs.mkdirSync(path.join(gitRoot, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(gitRoot, 'usr', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(gitRoot, 'bin', 'bash.exe'), '');
    fs.writeFileSync(path.join(gitRoot, 'usr', 'bin', 'bash.exe'), '');

    const wslSys = path.join(dir, 'C:', 'Windows', 'System32');
    const wslApps = path.join(dir, 'C:', 'Users', 'u', 'AppData', 'Local', 'Microsoft', 'WindowsApps');
    fs.mkdirSync(wslSys, { recursive: true });
    fs.mkdirSync(wslApps, { recursive: true });
    fs.writeFileSync(path.join(wslSys, 'bash.exe'), '');
    fs.writeFileSync(path.join(wslApps, 'bash.exe'), '');

    const goodBash = 'C:/Program Files/Git/bin/bash.exe';
    const goodHook = 'C:/Users/dev/.codex/skills/gstack/hosts/codex/hooks/codex-skill-route-hook';

    const rejected: Array<[string, string]> = [
      ['C:/Windows/System32/bash.exe', goodHook],
      ['C:/Users/u/AppData/Local/Microsoft/WindowsApps/bash.exe', goodHook],
      ['/usr/bin/bash', goodHook],
      [goodBash, '/c/Users/dev/hook'],
      [goodBash, 'C:/Users/missing/'],
      ['C:/Program Files/Git/bin/nonexistent.exe', goodHook],
      [goodBash, 'C:/Users/bad"quote/hook'],
      [goodBash, 'C:/Users/bad\nline/hook'],
      [goodBash, 'C:/Users/bad\rline/hook'],
      [goodBash, 'C:/Users/bad\u2028line/hook'],
    ];

    for (const [b, h] of rejected) {
      const r = runLauncher(b, h, '', dir);
      expect(r.status, 'expected rejection for bash=' + JSON.stringify(b) + ' hook=' + JSON.stringify(h)).not.toBe(0);
    }

    // bunBin prepend + deduplication + rejection of invalid/semicolon/relative bunBin paths.
    const withBun = runLauncher(goodBash, goodHook, 'C:/Program Files/Git/usr/bin', dir, "C:/Users/O'Brien/.local/bin");
    expect(withBun.status, withBun.stderr).toBe(0);
    expect(withBun.stdout.trim()).toBe(
      "$env:PATH = 'C:/Users/O''Brien/.local/bin;' + $env:PATH; & 'C:/Program Files/Git/bin/bash.exe' --noprofile --norc -- 'C:/Users/dev/.codex/skills/gstack/hosts/codex/hooks/codex-skill-route-hook'",
    );

    const msysUsr = path.join(dir, 'C:', 'msys64', 'usr', 'bin');
    fs.mkdirSync(msysUsr, { recursive: true });
    fs.writeFileSync(path.join(msysUsr, 'bash.exe'), '');
    const msysAndBun = runLauncher('C:/msys64/usr/bin/bash.exe', goodHook, 'C:/msys64/usr/bin', dir, 'C:/Users/dev/.local/bin');
    expect(msysAndBun.status, msysAndBun.stderr).toBe(0);
    expect(msysAndBun.stdout.trim()).toBe(
      "$env:PATH = 'C:/msys64/usr/bin;C:/Users/dev/.local/bin;' + $env:PATH; & 'C:/msys64/usr/bin/bash.exe' --noprofile --norc -- 'C:/Users/dev/.codex/skills/gstack/hosts/codex/hooks/codex-skill-route-hook'",
    );
    const msysDup = runLauncher('C:/msys64/usr/bin/bash.exe', goodHook, 'C:/msys64/usr/bin', dir, 'c:/msys64/usr/bin');
    expect(msysDup.status, msysDup.stderr).toBe(0);
    expect(msysDup.stdout.trim()).toBe(
      "$env:PATH = 'C:/msys64/usr/bin;' + $env:PATH; & 'C:/msys64/usr/bin/bash.exe' --noprofile --norc -- 'C:/Users/dev/.codex/skills/gstack/hosts/codex/hooks/codex-skill-route-hook'",
    );

    for (const badBin of ['/usr/local/bin', 'C:/Users/bad;path/bin', 'C:/Users/bad"q/bin', 'C:/Users/bad\nline/bin']) {
      expect(runLauncher(goodBash, goodHook, '', dir, badBin).status, 'expected bunBin rejection: ' + badBin).not.toBe(0);
    }
    expect(runLauncher('C:/msys64/usr/bin/bash.exe', goodHook, 'C:/msys64/bad;bin', dir).status).not.toBe(0);
  });

  test('copied Codex runtime root follows .source-path so routing hints and Stop contract blocks work without SKILL.md copies', () => {
    const codexHome = path.join(dir, 'codex-copied');
    const stateRoot = path.join(dir, 'state-copied');
    fs.mkdirSync(stateRoot, { recursive: true });
    const runtimeRoot = makeCopiedCodexRuntime(codexHome);
    expect(fs.existsSync(path.join(runtimeRoot, 'review', 'SKILL.md'))).toBe(false);

    const routeTs = path.join(runtimeRoot, 'hosts', 'codex', 'hooks', 'codex-skill-route-hook.ts');
    const routeRes = spawnSync(process.execPath, ['--no-env-file', '--config=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'), routeTs], {
      input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'please review my changes before merging', cwd: dir }),
      env: { ...process.env, CODEX_HOME: codexHome, GSTACK_INSTALLED_SKILLS_DIR: '', GSTACK_STATE_ROOT: stateRoot, GSTACK_SKILL_ROUTING: 'on' },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(routeRes.status, routeRes.stderr).toBe(0);
    const routeOut = JSON.parse(routeRes.stdout);
    expect(String(routeOut.hookSpecificOutput?.additionalContext ?? '')).toContain('review');

    const rolloutPath = path.join(dir, 'rollout-blocked.jsonl');
    fs.writeFileSync(rolloutPath, AT_FIRST_STOP_ROLLOUT);
    const stopTs = path.join(runtimeRoot, 'hosts', 'codex', 'hooks', 'codex-skill-contract-stop-hook.ts');
    const stopRes = spawnSync(process.execPath, ['--no-env-file', '--config=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'), stopTs], {
      input: JSON.stringify({
        hook_event_name: 'Stop',
        session_id: 'copied-rt-session',
        transcript_path: rolloutPath,
        stop_hook_active: false,
        last_assistant_message: 'Review looks good.',
        cwd: dir,
      }),
      env: { ...process.env, CODEX_HOME: codexHome, GSTACK_INSTALLED_SKILLS_DIR: '', GSTACK_STATE_ROOT: stateRoot, GSTACK_SKILL_CONTRACTS: 'on' },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(stopRes.status, stopRes.stderr).toBe(0);
    const stopOut = JSON.parse(stopRes.stdout);
    expect(stopOut.decision).toBe('block');
    expect(String(stopOut.reason ?? '')).toContain('review');
  });

  test.skipIf(process.platform !== 'win32')('real Windows PowerShell executes generated commandWindows with spaces, metacharacters, Unicode apostrophe, stripped PATH, and preserved exit code', () => {
    const codexHome = path.join(dir, 'codex');
    fs.mkdirSync(codexHome, { recursive: true });
    const hooksFile = path.join(codexHome, 'hooks.json');
    const hostileDir = path.join(dir, "hook %PATH% & O'Brien $(echo pwned) (2) O\u2019Brien", 'hosts', 'codex', 'hooks');
    fs.mkdirSync(hostileDir, { recursive: true });
    const hookScript = path.join(hostileDir, 'codex-skill-route-hook');
    const payloadOut = path.join(dir, 'payload.json');
    const markerPwned = path.join(dir, 'pwned');

    fs.writeFileSync(
      hookScript,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'out="$(cygpath -m "$GSTACK_TEST_PAYLOAD_OUT")"',
        'cat > "$out"',
        'exit "${GSTACK_TEST_EXIT_CODE:-0}"',
        '',
      ].join('\n'),
    );

    const posixFallback = hookScript.replaceAll('\\', '/');
    // Pre-seed an older bare registration without commandWindows to verify in-place upgrade.
    fs.writeFileSync(
      hooksFile,
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: 'command', command: posixFallback }] }],
        },
      }),
    );

    const reg = runBashFile(
      [
        'set -euo pipefail',
        BUN_CONFIG_LINE,
        'log() { printf "%s\n" "$*"; }',
        LAUNCHER_FN,
        GATE_FN,
        'IS_WINDOWS=1; CODEX_HOOKS_READY=1; NO_TEAM_MODE=0; _CODEX_HOOKS_CHANGED=0',
        'CODEX_ROUTE_HOOK="$GSTACK_TEST_HOOK"',
        'CODEX_SETTINGS_HOOK="$GSTACK_TEST_SETTINGS"',
        'CODEX_HOOKS_FILE="$GSTACK_TEST_HOOKS_FILE"',
        '_codex_hook_gate skill_routing on test',
      ],
      {
        env: {
          ...process.env,
          CODEX_HOME: codexHome,
          GSTACK_HOOKS_FORMAT: 'codex',
          GSTACK_TEST_HOOK: posixFallback,
          GSTACK_TEST_SETTINGS: path.join(ROOT, 'bin', 'gstack-settings-hook').replaceAll('\\', '/'),
          GSTACK_TEST_HOOKS_FILE: hooksFile.replaceAll('\\', '/'),
        },
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
    expect(reg.status, reg.stderr + '\n' + reg.stdout).toBe(0);
    expect(reg.stdout, 'stdout:\n' + reg.stdout + '\nstderr:\n' + reg.stderr).not.toContain('not registered');
    expect(reg.stdout, 'stdout:\n' + reg.stdout + '\nstderr:\n' + reg.stderr).toContain('registered Codex UserPromptSubmit hook');

    const entries = JSON.parse(fs.readFileSync(hooksFile, 'utf8')).hooks.UserPromptSubmit;
    expect(entries).toHaveLength(1);
    const cmdWin: string = entries[0].hooks[0].commandWindows;
    expect(typeof cmdWin).toBe('string');
    expect(cmdWin).toContain('--noprofile --norc --');
    expect(cmdWin).not.toMatch(/-EncodedCommand|-enc\b/i);

    // Strip Git's usr/bin from Windows PATH (removing all case variants of PATH) while keeping
    // standard Windows system env vars so the launcher must supply Unix tools (cat, cygpath).
    const sysRoot = process.env.SystemRoot ?? 'C:\\Windows';
    const strippedPath = sysRoot + '\\System32;' + sysRoot + '\\System32\\WindowsPowerShell\\v1.0';
    const makeStrippedEnv = (exitCode: string): NodeJS.ProcessEnv => {
      const env: NodeJS.ProcessEnv = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (!/^path$/i.test(k) && v !== undefined) env[k] = v;
      }
      env.PATH = strippedPath;
      env.GSTACK_TEST_PAYLOAD_OUT = payloadOut;
      env.GSTACK_TEST_EXIT_CODE = exitCode;
      return env;
    };
    const psExe = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const codexWrapped = cmdWin + '\nif ($?) { exit 0 }\nif ($LASTEXITCODE) { exit $LASTEXITCODE }\nexit 1';
    const samplePayload = JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'hello native windows' });

    const run = spawnSync(psExe, ['-NoProfile', '-Command', codexWrapped], {
      input: samplePayload,
      env: makeStrippedEnv('0'),
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(run.status, 'cmdWin=' + cmdWin + '\nstdout=' + run.stdout + '\nstderr=' + run.stderr).toBe(0);
    expect(
      fs.existsSync(payloadOut),
      'missing payloadOut; dir=' + JSON.stringify(fs.readdirSync(dir)) + '\ncmdWin=' + cmdWin + '\nstdout=' + run.stdout + '\nstderr=' + run.stderr,
    ).toBe(true);
    expect(JSON.parse(fs.readFileSync(payloadOut, 'utf8'))).toEqual(JSON.parse(samplePayload));
    expect(fs.existsSync(markerPwned)).toBe(false);

    // Verify non-zero exit code propagates cleanly through Codex's PowerShell wrapper.
    const nonZero = spawnSync(psExe, ['-NoProfile', '-Command', codexWrapped], {
      input: samplePayload,
      env: makeStrippedEnv('7'),
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(nonZero.status, nonZero.stderr).toBe(7);

    // Also verify pwsh.exe if installed on the runner.
    const pwsh = Bun.which('pwsh');
    if (pwsh) {
      fs.rmSync(payloadOut, { force: true });
      const runPwsh = spawnSync(pwsh, ['-NoProfile', '-Command', codexWrapped], {
        input: samplePayload,
        env: makeStrippedEnv('0'),
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(runPwsh.status, runPwsh.stderr + '\n' + runPwsh.stdout).toBe(0);
      expect(JSON.parse(fs.readFileSync(payloadOut, 'utf8'))).toEqual(JSON.parse(samplePayload));
    }
  }, 120_000);

  test.skipIf(process.platform !== 'win32')('real Windows PowerShell runs all four hooks from a copied runtime root with isolated Bun absent from Codex PATH', () => {
    const codexHome = path.join(dir, 'codex');
    const stateRoot = path.join(dir, 'state');
    const workDir = path.join(dir, 'work');
    const allowedDir = path.join(workDir, 'allowed');
    const isolatedBunDir = path.join(dir, 'isolated-bun-bin');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(stateRoot, { recursive: true });
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(isolatedBunDir, { recursive: true });
    fs.copyFileSync(process.execPath, path.join(isolatedBunDir, 'bun.exe'));
    fs.writeFileSync(path.join(stateRoot, 'freeze-dir.txt'), allowedDir + '\n');

    const runtimeRoot = makeCopiedCodexRuntime(codexHome);
    expect(fs.existsSync(path.join(runtimeRoot, 'review', 'SKILL.md'))).toBe(false);

    const hooksFile = path.join(codexHome, 'hooks.json');
    const guardHook = path.join(runtimeRoot, 'hosts', 'codex', 'hooks', 'codex-destructive-guard-hook').replaceAll('\\', '/');
    const freezeHook = path.join(runtimeRoot, 'hosts', 'codex', 'hooks', 'codex-freeze-hook').replaceAll('\\', '/');
    const routeHook = path.join(runtimeRoot, 'hosts', 'codex', 'hooks', 'codex-skill-route-hook').replaceAll('\\', '/');
    const contractHook = path.join(runtimeRoot, 'hosts', 'codex', 'hooks', 'codex-skill-contract-stop-hook').replaceAll('\\', '/');

    // During setup registration, put isolatedBunDir ahead of PATH so commandWindows pins it.
    const setupEnv: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (!/^path$/i.test(k) && v !== undefined) setupEnv[k] = v;
    }
    setupEnv.PATH = isolatedBunDir + ';' + (process.env.PATH ?? '');
    setupEnv.CODEX_HOME = codexHome;
    setupEnv.GSTACK_HOOKS_FORMAT = 'codex';
    setupEnv.TEST_ROUTE = routeHook;
    setupEnv.TEST_GUARD = guardHook;
    setupEnv.TEST_FREEZE = freezeHook;
    setupEnv.TEST_CONTRACT = contractHook;
    setupEnv.TEST_SETTINGS = path.join(ROOT, 'bin', 'gstack-settings-hook').replaceAll('\\', '/');
    setupEnv.TEST_HOOKS_FILE = hooksFile.replaceAll('\\', '/');

    const reg = runBashFile(
      [
        'set -euo pipefail',
        BUN_CONFIG_LINE,
        'log() { printf "%s\n" "$*"; }',
        LAUNCHER_FN,
        GATE_FN,
        'IS_WINDOWS=1; CODEX_HOOKS_READY=1; NO_TEAM_MODE=0; _CODEX_HOOKS_CHANGED=0',
        'CODEX_ROUTE_HOOK="$TEST_ROUTE"; CODEX_GUARD_HOOK="$TEST_GUARD"; CODEX_FREEZE_HOOK="$TEST_FREEZE"; CODEX_CONTRACT_HOOK="$TEST_CONTRACT"',
        'CODEX_SETTINGS_HOOK="$TEST_SETTINGS"; CODEX_HOOKS_FILE="$TEST_HOOKS_FILE"',
        '_codex_hook_gate skill_routing on test',
        '_codex_hook_gate destructive_guard on test',
        '_codex_hook_gate freeze on test',
        '_codex_hook_gate skill_contracts on test',
      ],
      {
        env: setupEnv,
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
    expect(reg.status, reg.stderr + '\n' + reg.stdout).toBe(0);
    expect(reg.stdout, 'stdout:\n' + reg.stdout + '\nstderr:\n' + reg.stderr).not.toContain('not registered');
    expect(reg.stdout, 'stdout:\n' + reg.stdout + '\nstderr:\n' + reg.stderr).toContain('registered Codex PreToolUse hook');

    const doc = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
    const guardCmd: string = doc.hooks.PreToolUse.find((g: any) => g.matcher === 'Bash').hooks[0].commandWindows;
    const freezeCmd: string = doc.hooks.PreToolUse.find((g: any) => g.matcher === 'apply_patch').hooks[0].commandWindows;
    const routeCmd: string = doc.hooks.UserPromptSubmit[0].hooks[0].commandWindows;
    const contractCmd: string = doc.hooks.Stop[0].hooks[0].commandWindows;
    expect(guardCmd).toContain(isolatedBunDir.replaceAll('\\', '/'));

    // Strip every PATH directory containing bun, python3, or node (and isolatedBunDir)
    // so commandWindows supplies the ONLY runtime (Bun) for both the TypeScript hook
    // entrypoint and careful/bin/hook-extract.sh's JSON extractor.
    const sysRoot = process.env.SystemRoot ?? 'C:\\Windows';
    const rawPath = Object.entries(process.env).find(([k]) => /^path$/i.test(k))?.[1] ?? '';
    const isoNorm = path.resolve(isolatedBunDir).toLowerCase();
    const pathWithoutRuntimes = rawPath
      .split(';')
      .filter((entry) => {
        const trimmed = entry.trim();
        if (!trimmed) return false;
        if (path.resolve(trimmed).toLowerCase() === isoNorm) return false;
        return (
          !fs.existsSync(path.join(trimmed, 'bun.exe')) &&
          !fs.existsSync(path.join(trimmed, 'bun')) &&
          !fs.existsSync(path.join(trimmed, 'python3.exe')) &&
          !fs.existsSync(path.join(trimmed, 'python3')) &&
          !fs.existsSync(path.join(trimmed, 'node.exe')) &&
          !fs.existsSync(path.join(trimmed, 'node'))
        );
      })
      .join(';');
    expect(Bun.which('bun', { PATH: pathWithoutRuntimes })).toBeNull();
    expect(Bun.which('python3', { PATH: pathWithoutRuntimes })).toBeNull();
    expect(Bun.which('node', { PATH: pathWithoutRuntimes })).toBeNull();
    const psExe = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const runHook = (commandWindows: string, payload: unknown, extraEnv: Record<string, string> = {}) => {
      const env: NodeJS.ProcessEnv = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (!/^path$/i.test(k) && v !== undefined) env[k] = v;
      }
      env.PATH = pathWithoutRuntimes;
      env.CODEX_HOME = codexHome;
      env.GSTACK_INSTALLED_SKILLS_DIR = '';
      env.GSTACK_STATE_ROOT = stateRoot;
      env.GSTACK_DESTRUCTIVE_GUARD = 'on';
      env.GSTACK_SKILL_ROUTING = 'on';
      env.GSTACK_SKILL_CONTRACTS = 'on';
      Object.assign(env, extraEnv);
      const wrapped = commandWindows + '\nif ($?) { exit 0 }\nif ($LASTEXITCODE) { exit $LASTEXITCODE }\nexit 1';
      return spawnSync(psExe, ['-NoProfile', '-Command', wrapped], {
        input: JSON.stringify(payload),
        env,
        encoding: 'utf8',
        timeout: 60_000,
      });
    };

    const guardRes = runHook(
      guardCmd,
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'rm -rf /' },
        cwd: workDir,
      },
      { GSTACK_SESSION_KIND: '', GSTACK_HEADLESS: '1' },
    );
    expect(guardRes.status, 'stdout=' + guardRes.stdout + '\nstderr=' + guardRes.stderr).toBe(0);
    const guardOut = JSON.parse(guardRes.stdout);
    expect(
      guardOut.hookSpecificOutput?.permissionDecision,
      'stdout=' + guardRes.stdout + '\nstderr=' + guardRes.stderr,
    ).toBe('deny');
    expect(guardOut.hookSpecificOutput?.permissionDecisionReason, guardRes.stdout).toContain('[careful][HIGH]');
    expect(guardOut.hookSpecificOutput?.permissionDecisionReason, guardRes.stdout).not.toContain('Could not parse');
    expect(guardOut.systemMessage, guardRes.stdout).toBeUndefined();

    // Native PowerShell commands sent under Codex's Bash matcher must also be blocked on Windows.
    const interactiveEnv = { GSTACK_SESSION_KIND: '', GSTACK_HEADLESS: '', OPENCLAW_SESSION: '', CI: '', GITHUB_ACTIONS: '', CODEX_THREAD_ID: '' };
    for (const [psCmd, pattern] of [
      ['Remove-Item -Recurse -Force C:\\proj', 'ps_remove_item'],
      ['Get-ChildItem build | ri -r -fo', 'ps_remove_item'],
      ['Format-Volume -DriveLetter D', 'ps_format_volume'],
    ]) {
      const psRes = runHook(
        guardCmd,
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_input: { command: psCmd },
          cwd: workDir,
        },
        interactiveEnv,
      );
      expect(psRes.status, psCmd + ' stderr=' + psRes.stderr).toBe(0);
      const psOut = JSON.parse(psRes.stdout);
      expect(psOut.hookSpecificOutput?.permissionDecision, psCmd + ' stdout=' + psRes.stdout).toBe('deny');
      expect(psOut.hookSpecificOutput?.permissionDecisionReason, psCmd).toContain('pattern: ' + pattern);
    }

    for (const safeCmd of ['Remove-Item x.txt', 'git status']) {
      const safeRes = runHook(
        guardCmd,
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_input: { command: safeCmd },
          cwd: workDir,
        },
        interactiveEnv,
      );
      expect(safeRes.status, safeCmd + ' stderr=' + safeRes.stderr).toBe(0);
      expect(safeRes.stdout.trim(), safeCmd).toBe('');
    }

    const freezeDeny = runHook(freezeCmd, {
      hook_event_name: 'PreToolUse',
      tool_name: 'apply_patch',
      tool_input: '*** Begin Patch\n*** Add File: outside.txt\n+blocked\n*** End Patch',
      cwd: workDir,
    });
    expect(freezeDeny.status, freezeDeny.stderr).toBe(0);
    expect(JSON.parse(freezeDeny.stdout).hookSpecificOutput.permissionDecision).toBe('deny');

    const freezeAllow = runHook(freezeCmd, {
      hook_event_name: 'PreToolUse',
      tool_name: 'apply_patch',
      tool_input: '*** Begin Patch\n*** Add File: allowed/ok.txt\n+ok\n*** End Patch',
      cwd: workDir,
    });
    expect(freezeAllow.status, freezeAllow.stderr).toBe(0);
    expect(freezeAllow.stdout.trim()).toBe('');

    const routeRes = runHook(routeCmd, {
      hook_event_name: 'UserPromptSubmit',
      prompt: 'please review my changes before merging',
      cwd: workDir,
    });
    expect(routeRes.status, routeRes.stderr).toBe(0);
    expect(String(JSON.parse(routeRes.stdout).hookSpecificOutput?.additionalContext ?? '')).toContain('review');

    const rolloutPath = path.join(dir, 'rollout-win-blocked.jsonl');
    fs.writeFileSync(rolloutPath, AT_FIRST_STOP_ROLLOUT);
    const stopRes = runHook(contractCmd, {
      hook_event_name: 'Stop',
      session_id: 'win-copied-rt-session',
      transcript_path: rolloutPath,
      stop_hook_active: false,
      last_assistant_message: 'Review looks good.',
      cwd: workDir,
    });
    expect(stopRes.status, stopRes.stderr).toBe(0);
    expect(JSON.parse(stopRes.stdout).decision).toBe('block');
  }, 120_000);
});
