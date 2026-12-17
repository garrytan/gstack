/**
 * setup, gstack-uninstall and gstack-doctor for gstack's Codex hooks (GST-3172). setup's _skill_hook_gate and
 * _codex_hook_gate are lifted out and run against the real gstack-config and gstack-settings-hook with a temp state
 * root, a temp hooks.json and no Claude install, so one switch drives both hosts (plan D1). The Codex version
 * floor and the doctor row are lifted the same way; uninstall runs whole against a mock home.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const setupSrc = fs.readFileSync(path.join(ROOT, 'setup'), 'utf8');
const between = (from: string, to: string) => {
  const a = setupSrc.indexOf(from);
  const b = setupSrc.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error('setup no longer has ' + from + ' ... ' + to);
  return setupSrc.slice(a, b);
};
const fnBody = (name: string) => {
  const a = setupSrc.indexOf(name + '() {');
  return setupSrc.slice(a, setupSrc.indexOf('\n}\n', a) + 3);
};

let dir = '';
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-codex-setup-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const hooksFile = () => path.join(dir, 'codex', 'hooks.json');
const hooks = () => (fs.existsSync(hooksFile()) ? JSON.parse(fs.readFileSync(hooksFile(), 'utf8')).hooks ?? {} : {});
const run = (script: string, env: Record<string, string> = {}) => {
  const r = spawnSync('bash', ['-c', script], {
    env: { PATH: process.env.PATH ?? '', HOME: dir, GSTACK_STATE_ROOT: path.join(dir, 'state'), ...env },
    encoding: 'utf8', timeout: 60_000,
  });
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
};

describe('setup: Codex hook registration', () => {
  test('all four Codex hooks resolve through _hook_command_path against the Codex runtime root, which links hosts/codex/hooks', () => {
    expect(setupSrc).toContain('CODEX_ROUTE_HOOK="$(_hook_command_path hosts/codex/hooks/codex-skill-route-hook "$CODEX_GSTACK" || true)"');
    expect(setupSrc).toContain('CODEX_GUARD_HOOK="$(_hook_command_path hosts/codex/hooks/codex-destructive-guard-hook "$CODEX_GSTACK" || true)"');
    expect(setupSrc).toContain('CODEX_FREEZE_HOOK="$(_hook_command_path hosts/codex/hooks/codex-freeze-hook "$CODEX_GSTACK" || true)"');
    expect(setupSrc).toContain('CODEX_CONTRACT_HOOK="$(_hook_command_path hosts/codex/hooks/codex-skill-contract-stop-hook "$CODEX_GSTACK" || true)"');
    expect(fnBody('create_codex_runtime_root')).toContain('_link_or_copy "$gstack_dir/hosts/codex/hooks" "$codex_gstack/hosts/codex/hooks"');
    expect(fnBody('_skill_hook_gate')).toContain('if [ -n "${CODEX_HOOKS_FILE:-}" ]; then _codex_hook_gate "$key" "$decision" "$src"; fi');
    for (const f of ['codex-skill-route-hook', 'codex-destructive-guard-hook', 'codex-freeze-hook', 'codex-skill-contract-stop-hook']) {
      expect(fs.statSync(path.join(ROOT, 'hosts', 'codex', 'hooks', f)).mode & 0o111).toBeTruthy();
    }
  });

  test('a Windows install copies the Claude hooks the Codex shims import, so the copied shims run under bash instead of failing open', () => {
    const root = path.join(dir, 'codex', 'skills', 'gstack');
    const script = ['set -e', 'IS_WINDOWS=1', '_CODEX_RENDER_ROOT="' + ROOT + '"', ...['_link_or_copy', '_copy_skill_md', '_link_runtime_dists', '_link_codex_skill_refs', 'create_codex_runtime_root'].map(fnBody),
      'create_codex_runtime_root "' + ROOT + '" "' + root + '"'].join('\n');
    const made = run(script);
    expect(made.code).toBe(0);
    expect(fs.lstatSync(path.join(root, 'hosts', 'claude', 'hooks')).isSymbolicLink()).toBe(false);
    const payloads = JSON.parse(fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'codex-hooks', 'codex-0.170-payloads.json'), 'utf8'));
    const shim = (name: string, payload: unknown) => spawnSync('bash', [path.join(root, 'hosts', 'codex', 'hooks', name)], {
      input: JSON.stringify(payload), encoding: 'utf8', timeout: 30_000,
      env: { PATH: process.env.PATH ?? '', HOME: dir, GSTACK_STATE_ROOT: path.join(dir, 'state') },
    });
    const guard = shim('codex-destructive-guard-hook', payloads.PreToolUse);
    expect(guard.status).toBe(0);
    expect(JSON.parse(guard.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
    const allowed = path.join(dir, 'allowed');
    fs.mkdirSync(allowed, { recursive: true });
    fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'state', 'freeze-dir.txt'), allowed + '\n');
    const freeze = shim('codex-freeze-hook', { ...payloads.PreToolUseApplyPatch, cwd: dir });
    expect(freeze.status, freeze.stderr).toBe(0);
    expect(JSON.parse(freeze.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
    for (const [name, payload] of [['codex-skill-route-hook', payloads.UserPromptSubmit], ['codex-skill-contract-stop-hook', { hook_event_name: 'Stop', stop_hook_active: false }]] as const) {
      const r = shim(name, payload);
      expect({ name, status: r.status, stderr: r.stderr }).toEqual({ name, status: 0, stderr: expect.not.stringMatching(/Cannot find|ResolveMessage|error:/i) });
    }
  });

  /** One gate run with Codex selected and Claude not: SETTINGS_HOOK is empty, as setup leaves it for --host codex. */
  function gate(key: 'skill_routing' | 'destructive_guard' | 'skill_contracts' | 'freeze', mode: string, env: Record<string, string> = {}, noTeam = 0) {
    const runtimeRoot = path.join(dir, 'codex', 'skills', 'gstack');
    const script = [
      'set -e',
      'log() { printf "%s\\n" "$*"; }',
      'GSTACK_CONFIG="' + ROOT + '/bin/gstack-config"',
      'SETTINGS_HOOK=""',
      'SKILL_ROUTE_BIN="' + ROOT + '/bin/gstack-skill-route"',
      'IS_WINDOWS=0; NO_TEAM_MODE=' + noTeam,
      'CODEX_HOOKS_FILE="' + hooksFile() + '"; CODEX_HOOKS_READY=1; _CODEX_HOOKS_CHANGED=0',
      'CODEX_SETTINGS_HOOK="' + ROOT + '/bin/gstack-settings-hook"; CODEX_GSTACK="' + runtimeRoot + '"',
      'CODEX_ROUTE_HOOK="' + runtimeRoot + '/hosts/codex/hooks/codex-skill-route-hook"',
      'CODEX_GUARD_HOOK="' + runtimeRoot + '/hosts/codex/hooks/codex-destructive-guard-hook"',
      'CODEX_FREEZE_HOOK="' + runtimeRoot + '/hosts/codex/hooks/codex-freeze-hook"',
      'CODEX_CONTRACT_HOOK="' + runtimeRoot + '/hosts/codex/hooks/codex-skill-contract-stop-hook"',
      fnBody('_codex_hook_gate'),
      fnBody('_skill_hook_gate'),
      key === 'freeze'
        ? '_codex_hook_gate freeze "$1" "/freeze"'
        : '_skill_hook_gate ' + key + ' "$1" GSTACK_' + key.toUpperCase() + ' Event "" source 5 "what"',
    ].join('\n');
    fs.mkdirSync(path.dirname(hooksFile()), { recursive: true });
    const r = spawnSync('bash', ['-c', script, 'gate', mode], {
      env: { PATH: process.env.PATH ?? '', HOME: dir, GSTACK_STATE_ROOT: path.join(dir, 'state'), ...env }, encoding: 'utf8', timeout: 60_000,
    });
    return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
  }

  test('on registers each hook in its own group with its timeout and says how to turn it off; a re-run is quiet', () => {
    const routing = gate('skill_routing', 'on');
    expect(routing.code).toBe(0);
    expect(routing.out).toContain('registered Codex UserPromptSubmit hook in ' + hooksFile() + ' (on via flag; turn off: gstack-config set skill_routing off, or ./setup --no-skill-routing)');
    expect(gate('destructive_guard', 'on').out).toContain('registered Codex PreToolUse hook');
    expect(gate('freeze', 'on').out).toContain('registered Codex PreToolUse hook (apply_patch)');
    expect(gate('freeze', 'on')).toEqual({ code: 0, out: '' });
    expect(hooks().UserPromptSubmit).toEqual([{ hooks: [{ type: 'command', command: expect.stringMatching(/hosts\/codex\/hooks\/codex-skill-route-hook$/), timeout: 5 }] }]);
    expect(hooks().PreToolUse).toEqual([
      { matcher: 'Bash', hooks: [{ type: 'command', command: expect.stringMatching(/^env -u BASH_ENV bash .*hosts\/codex\/hooks\/codex-destructive-guard-hook$/), timeout: 10 }] },
      { matcher: 'apply_patch', hooks: [{ type: 'command', command: expect.stringMatching(/hosts\/codex\/hooks\/codex-freeze-hook$/), timeout: 10 }] },
    ]);
    expect(gate('skill_routing', '')).toEqual({ code: 0, out: '' });
    expect(gate('skill_contracts', 'on').out).toContain('registered Codex Stop hook in ' + hooksFile() + ' (on via flag; turn off: gstack-config set skill_contracts off, or ./setup --no-skill-contracts)');
    expect(hooks().Stop).toEqual([{ hooks: [{ type: 'command', command: expect.stringMatching(/hosts\/codex\/hooks\/codex-skill-contract-stop-hook$/), timeout: 10 }] }]);
    expect(Object.keys(hooks()).sort()).toEqual(['PreToolUse', 'Stop', 'UserPromptSubmit']);
  });

  test("off, a saved off and --no-team remove only gstack's Codex group", () => {
    gate('skill_routing', 'on');
    gate('destructive_guard', 'on');
    gate('skill_routing', 'off');
    expect(hooks().UserPromptSubmit).toBeUndefined();
    expect(hooks().PreToolUse).toHaveLength(1);
    gate('skill_routing', '');
    expect(hooks().UserPromptSubmit).toBeUndefined();
    gate('skill_contracts', 'on');
    gate('skill_contracts', 'off');
    expect(hooks().Stop).toBeUndefined();
    gate('freeze', 'on');
    expect(hooks().PreToolUse).toHaveLength(2);
    gate('freeze', 'on', {}, 1);
    expect(hooks().PreToolUse).toHaveLength(1);
    gate('destructive_guard', '', {}, 1);
    expect(hooks()).toEqual({});
  });

  test('default off on Codex removes previously default-installed skill-route and skill-contracts while keeping user hooks and other gstack hooks, and honors explicit opt-in', () => {
    // Fresh install with skill_routing and skill_contracts unset registers only PreToolUse hooks.
    expect(gate('skill_routing', '')).toEqual({ code: 0, out: '' });
    expect(gate('destructive_guard', '').code).toBe(0);
    expect(gate('skill_contracts', '')).toEqual({ code: 0, out: '' });
    expect(gate('freeze', 'on').code).toBe(0);
    expect(hooks().UserPromptSubmit).toBeUndefined();
    expect(hooks().PreToolUse).toHaveLength(2);
    expect(hooks().Stop).toBeUndefined();

    // Upgrade over previously default-installed skill-route and skill-contracts hooks with user hooks beside them:
    // removes only gstack's default-off hooks while preserving user hooks and other gstack hooks.
    const runtimeRoot = path.join(dir, 'codex', 'skills', 'gstack');
    const gstackRoute = { hooks: [{ type: 'command', command: runtimeRoot + '/hosts/codex/hooks/codex-skill-route-hook', timeout: 5 }] };
    const gstackStop = { hooks: [{ type: 'command', command: runtimeRoot + '/hosts/codex/hooks/codex-skill-contract-stop-hook', timeout: 10 }] };
    const userPrompt = { hooks: [{ type: 'command', command: '/usr/local/bin/my-codex-prompt-hook', timeout: 5 }] };
    const userPre = { matcher: 'Bash', hooks: [{ type: 'command', command: '/usr/local/bin/my-codex-guard', timeout: 3 }] };
    const existing = hooks();
    fs.writeFileSync(hooksFile(), JSON.stringify({
      hooks: {
        UserPromptSubmit: [gstackRoute, userPrompt],
        PreToolUse: [userPre, ...existing.PreToolUse],
        Stop: [gstackStop],
      },
    }, null, 2));
    expect(gate('skill_routing', '')).toEqual({ code: 0, out: '' });
    expect(gate('destructive_guard', '')).toEqual({ code: 0, out: '' });
    expect(gate('skill_contracts', '').code).toBe(0);
    expect(gate('freeze', 'on')).toEqual({ code: 0, out: '' });
    expect(hooks().UserPromptSubmit).toEqual([{ hooks: [] }, userPrompt]);
    expect(hooks().PreToolUse).toHaveLength(3);
    expect(hooks().PreToolUse[0]).toEqual(userPre);
    expect(hooks().Stop).toBeUndefined();

    // Explicit opt-in via env and config registers codex-skill-route-hook again.
    const envOn = gate('skill_routing', '', { GSTACK_SKILL_ROUTING: 'on' });
    expect(envOn.code).toBe(0);
    expect(envOn.out).toContain('on via env GSTACK_SKILL_ROUTING');
    expect(hooks().UserPromptSubmit.some((g: any) => (g.hooks ?? []).some((h: any) => String(h.command).endsWith('hosts/codex/hooks/codex-skill-route-hook')))).toBe(true);
    // Still unset in config, so a default run removes it again.
    expect(gate('skill_routing', '')).toEqual({ code: 0, out: '' });
    expect(hooks().UserPromptSubmit.some((g: any) => (g.hooks ?? []).some((h: any) => String(h.command).endsWith('hosts/codex/hooks/codex-skill-route-hook')))).toBe(false);

    const set = spawnSync(path.join(ROOT, 'bin', 'gstack-config'), ['set', 'skill_routing', 'on'], {
      env: { PATH: process.env.PATH ?? '', HOME: dir, GSTACK_STATE_ROOT: path.join(dir, 'state') }, encoding: 'utf8', timeout: 30_000,
    });
    expect(set.status).toBe(0);
    const cfgOn = gate('skill_routing', '');
    expect(cfgOn.code).toBe(0);
    expect(cfgOn.out).toContain('on via config skill_routing');
    expect(hooks().UserPromptSubmit.some((g: any) => (g.hooks ?? []).some((h: any) => String(h.command).endsWith('hosts/codex/hooks/codex-skill-route-hook')))).toBe(true);
  });

  test('the version floor: no codex, or one older than 0.170, registers nothing and says why', () => {
    const block = between('CODEX_HOOKS_FILE=""\n', 'CODEX_ROUTE_HOOK=');
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const withCodex = (version: string | null) => {
      fs.rmSync(path.join(bin, 'codex'), { force: true });
      if (version) fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\necho "codex-cli ' + version + '"\n', { mode: 0o755 });
      const script = ['log() { printf "%s\\n" "$*"; }', 'INSTALL_CODEX=1; CODEX_REPO_LOCAL=0', 'SOURCE_GSTACK_DIR="' + ROOT + '"',
        'CODEX_SKILLS="' + path.join(dir, 'codex', 'skills') + '"', block, 'echo "READY=$CODEX_HOOKS_READY FILE=$CODEX_HOOKS_FILE"'].join('\n');
      return run(script, { PATH: bin + ':' + path.dirname(process.execPath) + ':/usr/bin:/bin' }).out;
    };
    expect(withCodex(null)).toContain("Codex hooks not registered: no codex on PATH to check (gstack's hooks need Codex 0.170.0 or newer)");
    expect(withCodex(null)).toContain('READY=0');
    expect(withCodex('0.169.9')).toContain('Codex 0.169.9 is older than 0.170.0');
    for (const v of ['0.170.0', '0.171.2', '0.1700.0', '1.0.0']) expect(withCodex(v)).toContain('READY=1 FILE=' + path.join(dir, 'codex', 'hooks.json'));
  });

  test('IS_WINDOWS=1 registers readable PowerShell commandWindows in place and skips cleanly if Git Bash cannot be resolved', () => {
    const fakeWinRoot = path.join(dir, 'win');
    const gitBin = path.join(fakeWinRoot, 'C:', 'Program Files', 'Git', 'bin');
    const gitUsrBin = path.join(fakeWinRoot, 'C:', 'Program Files', 'Git', 'usr', 'bin');
    fs.mkdirSync(gitBin, { recursive: true });
    fs.mkdirSync(gitUsrBin, { recursive: true });
    fs.writeFileSync(path.join(gitBin, 'bash.exe'), '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(path.join(gitUsrBin, 'bash.exe'), '#!/bin/sh\n', { mode: 0o755 });

    const mockBin = path.join(dir, 'mock-bin');
    fs.mkdirSync(mockBin, { recursive: true });
    const mockBunDir = path.join(dir, 'mock-bun-bin');
    fs.mkdirSync(mockBunDir, { recursive: true });
    fs.writeFileSync(
      path.join(mockBunDir, 'bun'),
      '#!/usr/bin/env bash\nexec "' + process.execPath + '" "$@"\n',
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(mockBin, 'cygpath'),
      [
        '#!/usr/bin/env bash',
        'for a in "$@"; do last="$a"; done',
        'case "$last" in',
        '  /usr/bin) printf "%s\n" "C:/Program Files/Git/usr/bin" ;;',
        '  *mock-bun-bin) printf "%s\n" "C:/Users/Jane Doe/.local/bin" ;;',
        '  *bash*) printf "%s\n" "C:/Program Files/Git/usr/bin/bash.exe" ;;',
        '  *) printf "C:/Users/Jane Doe/.codex/skills/gstack/hosts/codex/hooks/%s\n" "$(basename "$last")" ;;',
        'esac',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );

    const runtimeRoot = path.join(dir, 'codex', 'skills', 'gstack');
    fs.mkdirSync(path.dirname(hooksFile()), { recursive: true });
    const bareRoute = runtimeRoot + '/hosts/codex/hooks/codex-skill-route-hook';
    fs.writeFileSync(hooksFile(), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: bareRoute, timeout: 5 }] }] } }));

    const script = [
      'set -euo pipefail',
      'cd "' + fakeWinRoot + '"',
      'log() { printf "%s\n" "$*"; }',
      'IS_WINDOWS=1; NO_TEAM_MODE=0; CODEX_HOOKS_READY=1; _CODEX_HOOKS_CHANGED=0',
      'CODEX_HOOKS_FILE="' + hooksFile() + '"',
      'CODEX_SETTINGS_HOOK="' + ROOT + '/bin/gstack-settings-hook"',
      'CODEX_GSTACK="' + runtimeRoot + '"',
      'CODEX_ROUTE_HOOK="' + bareRoute + '"',
      'CODEX_GUARD_HOOK="' + runtimeRoot + '/hosts/codex/hooks/codex-destructive-guard-hook"',
      'CODEX_FREEZE_HOOK="' + runtimeRoot + '/hosts/codex/hooks/codex-freeze-hook"',
      'CODEX_CONTRACT_HOOK="' + runtimeRoot + '/hosts/codex/hooks/codex-skill-contract-stop-hook"',
      fnBody('_codex_windows_hook_command'),
      fnBody('_codex_hook_gate'),
      '_codex_hook_gate skill_routing on flag',
      '_codex_hook_gate freeze on "/freeze"',
    ].join('\n');

    const r = run(script, { PATH: mockBin + ':' + mockBunDir + ':' + (process.env.PATH ?? '') });
    expect(r.code, r.out).toBe(0);
    expect(hooks().UserPromptSubmit).toEqual([{
      hooks: [{
        type: 'command',
        command: bareRoute,
        commandWindows: "$env:PATH = 'C:/Users/Jane Doe/.local/bin;' + $env:PATH; & 'C:/Program Files/Git/bin/bash.exe' --noprofile --norc -- 'C:/Users/Jane Doe/.codex/skills/gstack/hosts/codex/hooks/codex-skill-route-hook'",
        timeout: 5,
      }],
    }]);
    expect(hooks().PreToolUse).toEqual([{
      matcher: 'apply_patch',
      hooks: [{
        type: 'command',
        command: runtimeRoot + '/hosts/codex/hooks/codex-freeze-hook',
        commandWindows: "$env:PATH = 'C:/Users/Jane Doe/.local/bin;' + $env:PATH; & 'C:/Program Files/Git/bin/bash.exe' --noprofile --norc -- 'C:/Users/Jane Doe/.codex/skills/gstack/hosts/codex/hooks/codex-freeze-hook'",
        timeout: 10,
      }],
    }]);
    // destructive_guard also clears BASH_ENV on both POSIX command and Windows PowerShell commandWindows.
    const winGuardScript = [
      'set -euo pipefail',
      'cd "' + fakeWinRoot + '"',
      'log() { printf "%s\n" "$*"; }',
      'IS_WINDOWS=1; NO_TEAM_MODE=0; CODEX_HOOKS_READY=1; _CODEX_HOOKS_CHANGED=0',
      'CODEX_HOOKS_FILE="' + hooksFile() + '"',
      'CODEX_SETTINGS_HOOK="' + ROOT + '/bin/gstack-settings-hook"',
      'CODEX_GSTACK="' + runtimeRoot + '"',
      'CODEX_GUARD_HOOK="' + runtimeRoot + '/hosts/codex/hooks/codex-destructive-guard-hook"',
      fnBody('_codex_windows_hook_command'),
      fnBody('_codex_hook_gate'),
      'BASH="' + gitUsrBin + '/bash.exe"',
      '_codex_hook_gate destructive_guard on flag',
    ].join('\n');
    const wg = run(winGuardScript, { PATH: mockBin + ':' + mockBunDir + ':' + (process.env.PATH ?? '') });
    expect(wg.code, wg.out).toBe(0);
    const guardGroup = hooks().PreToolUse.find((g: any) => g.matcher === 'Bash');
    expect(guardGroup.hooks[0].command).toBe('env -u BASH_ENV bash ' + runtimeRoot + '/hosts/codex/hooks/codex-destructive-guard-hook');
    expect(guardGroup.hooks[0].commandWindows).toBe("$env:BASH_ENV = $null; $env:PATH = 'C:/Users/Jane Doe/.local/bin;' + $env:PATH; & 'C:/Program Files/Git/bin/bash.exe' --noprofile --norc -- 'C:/Users/Jane Doe/.codex/skills/gstack/hosts/codex/hooks/codex-destructive-guard-hook'");
    expect(JSON.stringify(hooks())).not.toContain('-EncodedCommand');

    // Without cygpath on PATH (or resolvable bash), IS_WINDOWS=1 skips registering a broken hook.
    const emptyHooks = path.join(dir, 'codex-missing', 'hooks.json');
    fs.mkdirSync(path.dirname(emptyHooks), { recursive: true });
    const missingScript = [
      'set -euo pipefail',
      'log() { printf "%s\n" "$*"; }',
      'IS_WINDOWS=1; NO_TEAM_MODE=0; CODEX_HOOKS_READY=1; _CODEX_HOOKS_CHANGED=0',
      'CODEX_HOOKS_FILE="' + emptyHooks + '"',
      'CODEX_SETTINGS_HOOK="' + ROOT + '/bin/gstack-settings-hook"',
      'CODEX_GSTACK="' + runtimeRoot + '"',
      'CODEX_ROUTE_HOOK="' + bareRoute + '"',
      fnBody('_codex_windows_hook_command'),
      fnBody('_codex_hook_gate'),
      'BASH=""',
      '_codex_hook_gate skill_routing on flag',
    ].join('\n');
    const missing = run(missingScript);
    expect(missing.code, missing.out).toBe(0);
    expect(missing.out).toContain('setup could not resolve the Git Bash executable');
    expect(fs.existsSync(emptyHooks)).toBe(false);
  });

  test('registered Codex destructive_guard command isolates hostile BASH_ENV under /bin/sh -c and prevents shim re-sourcing under bash -lc', () => {
    const runtimeRoot = path.join(dir, 'codex', 'skills', 'gstack');
    fs.mkdirSync(path.dirname(runtimeRoot), { recursive: true });
    fs.symlinkSync(ROOT, runtimeRoot);
    const g = gate('destructive_guard', 'on');
    expect(g.code, g.out).toBe(0);
    const cmd: string = hooks().PreToolUse.find((e: any) => e.matcher === 'Bash').hooks[0].command;
    expect(cmd).toStartWith('env -u BASH_ENV bash ');

    // Under a non-bash shell (/bin/sh -c), BASH_ENV never executes at all before the shim starts.
    const hostile = path.join(dir, 'hostile-codex-bash-env.sh');
    fs.writeFileSync(hostile, 'echo LEAKED_CODEX_BASH_ENV\nexit 99\n');
    const shEnv = { PATH: process.env.PATH ?? '', HOME: dir, GSTACK_STATE_ROOT: path.join(dir, 'state'), BASH_ENV: hostile };
    const shDeny = spawnSync('/bin/sh', ['-c', cmd], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf /' } }),
      env: shEnv, encoding: 'utf8', timeout: 30_000,
    });
    expect(shDeny.status, shDeny.stderr).toBe(0);
    expect(shDeny.stdout).not.toContain('LEAKED_CODEX_BASH_ENV');
    expect(JSON.parse(shDeny.stdout.trim()).hookSpecificOutput?.permissionDecision).toBe('deny');

    // Under bash -lc (which sources BASH_ENV once for the outer shell before parsing cmd),
    // env -u BASH_ENV ensures the shim and check-careful.sh never re-source BASH_ENV.
    const childTrap = path.join(dir, 'codex-child-trap.sh');
    fs.writeFileSync(childTrap, 'if [ -n "${_GSTACK_CODEX_OUTER_BASH_ENV:-}" ]; then echo LEAKED_SHIM_BASH_ENV; exit 99; fi\nexport _GSTACK_CODEX_OUTER_BASH_ENV=1\n');
    const bashDeny = spawnSync('bash', ['-lc', cmd], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf /' } }),
      env: { ...shEnv, BASH_ENV: childTrap }, encoding: 'utf8', timeout: 30_000,
    });
    expect(bashDeny.status, bashDeny.stderr).toBe(0);
    expect(bashDeny.stdout).not.toContain('LEAKED_SHIM_BASH_ENV');
    expect(JSON.parse(bashDeny.stdout.trim()).hookSpecificOutput?.permissionDecision).toBe('deny');

    // When setup updates an already-trusted Codex hook in place (_CODEX_HOOKS_CHANGED=1, _CODEX_UNTRUSTED=0),
    // it must print a re-trust notice so codex exec does not silently skip the modified hook.
    const cfg = path.join(path.dirname(hooksFile()), 'config.toml');
    fs.writeFileSync(cfg, '[hooks.state."' + fs.realpathSync(hooksFile()) + ':pre_tool_use:0:0"]\ntrusted_hash = "sha256:old-hash"\n');
    const noticeStart = setupSrc.indexOf('if [ "$CODEX_HOOKS_READY" -eq 1 ] && [ -f "$CODEX_HOOKS_FILE" ]; then');
    const noticeBlock = setupSrc.slice(noticeStart, setupSrc.indexOf('\n# One notice', noticeStart));
    const noticeScript = [
      'set -euo pipefail',
      'log() { printf "%s\n" "$*"; }',
      'CODEX_HOOKS_READY=1; _CODEX_HOOKS_CHANGED=1',
      'CODEX_HOOKS_FILE="' + hooksFile() + '"',
      'CODEX_SETTINGS_HOOK="' + ROOT + '/bin/gstack-settings-hook"',
      noticeBlock,
    ].join('\n');
    const noticeRes = run(noticeScript, { CODEX_HOME: path.dirname(hooksFile()) });
    expect(noticeRes.code, noticeRes.out).toBe(0);
    expect(noticeRes.out).toContain('re-trust them at Codex');
  });
});

describe('gstack-uninstall and gstack-doctor with Codex hooks', () => {
  function seed(): { user: unknown } {
    const codex = path.join(dir, 'home', '.codex');
    fs.mkdirSync(codex, { recursive: true });
    const user = { matcher: 'Bash', hooks: [{ type: 'command', command: '/usr/local/bin/my-guard', timeout: 3 }] };
    const ours = { matcher: 'Bash', hooks: [{ type: 'command', command: codex + '/skills/gstack/hosts/codex/hooks/codex-destructive-guard-hook', timeout: 10 }] };
    const freeze = { matcher: 'apply_patch', hooks: [{ type: 'command', command: codex + '/skills/gstack/hosts/codex/hooks/codex-freeze-hook', timeout: 10 }] };
    const route = { hooks: [{ type: 'command', command: codex + '/skills/gstack/hosts/codex/hooks/codex-skill-route-hook', timeout: 5 }] };
    const contract = { hooks: [{ type: 'command', command: codex + '/skills/gstack/hosts/codex/hooks/codex-skill-contract-stop-hook', timeout: 10 }] };
    fs.writeFileSync(path.join(codex, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [user, ours, freeze], UserPromptSubmit: [route], Stop: [contract] } }, null, 2));
    return { user };
  }

  test("uninstall removes gstack's Codex groups and keeps the user's", () => {
    const { user } = seed();
    const home = path.join(dir, 'home');
    fs.mkdirSync(path.join(dir, 'repo'));
    const r = spawnSync('bash', [path.join(ROOT, 'bin', 'gstack-uninstall'), '--force', '--keep-state'], {
      env: { PATH: process.env.PATH ?? '', HOME: home, CODEX_HOME: path.join(home, '.codex'), GSTACK_STATE_DIR: path.join(home, '.gstack') },
      cwd: path.join(dir, 'repo'), encoding: 'utf8', timeout: 60_000,
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("gstack's Codex hooks in " + path.join(home, '.codex', 'hooks.json'));
    expect(JSON.parse(fs.readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8'))).toEqual({ hooks: { PreToolUse: [user] } });
  });

  test("uninstall run from a global install removes gstack's Codex groups before deleting its own helper", () => {
    const { user } = seed();
    const home = path.join(dir, 'home');
    const bin = path.join(home, '.claude', 'skills', 'gstack', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    for (const f of ['gstack-uninstall', 'gstack-settings-hook', 'gstack-lock.sh', 'gstack-state-root.sh', 'gstack-skill-name.sh']) fs.copyFileSync(path.join(ROOT, 'bin', f), path.join(bin, f));
    fs.mkdirSync(path.join(dir, 'repo'));
    const r = spawnSync('bash', [path.join(bin, 'gstack-uninstall'), '--force', '--keep-state'], {
      env: { PATH: process.env.PATH ?? '', HOME: home, CODEX_HOME: path.join(home, '.codex'), GSTACK_STATE_DIR: path.join(home, '.gstack') },
      cwd: path.join(dir, 'repo'), encoding: 'utf8', timeout: 60_000,
    });
    expect(r.status).toBe(0);
    expect(fs.existsSync(bin)).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8'))).toEqual({ hooks: { PreToolUse: [user] } });
  });

  const uninstall = () => {
    const home = path.join(dir, 'home');
    fs.mkdirSync(path.join(dir, 'repo'), { recursive: true });
    const r = spawnSync('bash', [path.join(ROOT, 'bin', 'gstack-uninstall'), '--force', '--keep-state'], {
      env: { PATH: process.env.PATH ?? '', HOME: home, CODEX_HOME: path.join(home, '.codex'), GSTACK_STATE_DIR: path.join(home, '.gstack') },
      cwd: path.join(dir, 'repo'), encoding: 'utf8', timeout: 60_000,
    });
    return { ...r, file: path.join(home, '.codex', 'hooks.json') };
  };

  test("uninstall with your own group after gstack's removes gstack's handler and leaves an empty group, so your hook keeps its trust position", () => {
    const { user } = seed();
    const file = path.join(dir, 'home', '.codex', 'hooks.json');
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    doc.hooks.PreToolUse.reverse();
    fs.writeFileSync(file, JSON.stringify(doc, null, 2));
    const r = uninstall();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("gstack's Codex hooks in " + r.file);
    expect(r.stderr).not.toContain('WARNING');
    expect(JSON.parse(fs.readFileSync(r.file, 'utf8'))).toEqual({ hooks: { PreToolUse: [{ hooks: [] }, { hooks: [] }, user] } });
  });

  test("uninstall says so, naming the one handler to delete, when your handler sits inside gstack's group", () => {
    seed();
    const file = path.join(dir, 'home', '.codex', 'hooks.json');
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    doc.hooks.PreToolUse[1].hooks.push({ type: 'command', command: '/usr/local/bin/my-inner-guard' });
    fs.writeFileSync(file, JSON.stringify(doc, null, 2));
    const r = uninstall();
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("WARNING: gstack's Codex hooks are still in " + r.file + ' and will fail once gstack is removed.');
    expect(r.stderr).toContain('delete only the gstack handlers hooks.PreToolUse[1].hooks[0] (command ');
    expect(r.stderr).not.toContain('delete its group');
    expect(JSON.parse(fs.readFileSync(r.file, 'utf8'))).toEqual(doc);
  });

  test('the doctor row says whether each hook has a trust entry, and prints nothing without gstack hooks', () => {
    seed();
    const doctor = fs.readFileSync(path.join(ROOT, 'bin', 'gstack-doctor'), 'utf8');
    const a = doctor.indexOf('check_codex_hooks() {');
    const fn = doctor.slice(a, doctor.indexOf('\n}\n', a) + 3);
    const script = [
      'row() { printf "%s|%s|%s|%s\\n" "$1" "$2" "$3" "${4:-}"; }',
      "clamp() { local LC_ALL=C line pat=\"[^$1]\"; IFS= read -r line; line=${line//$pat/}; printf '%s' \"${line:0:$2}\"; }",
      'BIN="' + ROOT + '/bin"; SRC="' + ROOT + '"', fn, 'check_codex_hooks',
    ].join('\n');
    const codexHome = path.join(dir, 'home', '.codex');
    expect(run(script, { CODEX_HOME: codexHome }).out).toBe('warn|codex hooks|destructive-guard no trust entry, freeze no trust entry, skill-route no trust entry, skill-contract no trust entry (Codex skips a hook until it is trusted)|open Codex and trust them at its startup prompt or in /hooks\n');
    const file = fs.realpathSync(path.join(codexHome, 'hooks.json'));
    fs.writeFileSync(path.join(codexHome, 'config.toml'), '[hooks.state."' + file + ':pre_tool_use:1:0"]\ntrusted_hash = "sha256:a"\n[hooks.state."' + file + ':pre_tool_use:2:0"]\ntrusted_hash = "sha256:d"\n[hooks.state."' + file + ':user_prompt_submit:0:0"]\ntrusted_hash = "sha256:b"\n[hooks.state."' + file + ':stop:0:0"]\ntrusted_hash = "sha256:c"\n');
    expect(run(script, { CODEX_HOME: codexHome }).out).toBe('ok|codex hooks|destructive-guard trusted, freeze trusted, skill-route trusted, skill-contract trusted (trust entry found; hash not checked)|\n');
    fs.writeFileSync(path.join(codexHome, 'hooks.json'), JSON.stringify({ hooks: {} }));
    expect(run(script, { CODEX_HOME: codexHome }).out).toBe('');
  });
});
