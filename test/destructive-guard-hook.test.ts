/**
 * hosts/claude/hooks/destructive-guard-hook (GST-3110): /careful's destructive-command check as an every-session
 * PreToolUse hook with destructive_guard on, which every test here saves in its config (the default, wipes, is in
 * test/destructive-guard-wipes.test.ts). Its decisions are check-careful.sh's own; an ask names the hook and its off switch, a deny does
 * not; the destructive_guard switch (env, then config, then SWITCH_DEFAULT) turns it off.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import {
  ASK_NOTE,
  MAX_STDIN_BYTES,
  STDIN_TIMEOUT_MS,
  isUnverifiedClassifierAsk,
  readBoundedStdin,
  stdinReadBudgetMs,
} from '../hosts/claude/hooks/destructive-guard-hook.ts';

const ROOT = path.resolve(import.meta.dir, '..');
// The shims run from a copy: ./setup may have saved a working Bun in this checkout's .gstack-bun-path, which the
// cases with no Bun on PATH would then find.
const SHIMS = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-dguard-shims-'));
for (const rel of ['hosts/claude/hooks', 'hosts/codex/hooks']) fs.cpSync(path.join(ROOT, rel), path.join(SHIMS, rel), { recursive: true });
for (const rel of ['lib', 'bin', 'careful']) fs.symlinkSync(path.join(ROOT, rel), path.join(SHIMS, rel));
afterAll(() => fs.rmSync(SHIMS, { recursive: true, force: true }));
const SHIM = path.join(SHIMS, 'hosts', 'claude', 'hooks', 'destructive-guard-hook');
const CHECK = path.join(ROOT, 'careful', 'bin', 'check-careful.sh');

let state = '';
beforeEach(() => {
  state = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-dguard-'));
  fs.writeFileSync(path.join(state, 'config.yaml'), 'destructive_guard: on\n');
});
afterEach(() => fs.rmSync(state, { recursive: true, force: true }));

const payload = (command: string, tool = 'Bash') => JSON.stringify({ session_id: 's', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command } });
const run = (file: string, input: string, env: Record<string, string> = {}) => {
  const r = spawnSync('bash', [file], { input, env: { PATH: process.env.PATH ?? '', HOME: state, GSTACK_STATE_ROOT: state, ...env }, encoding: 'utf8', timeout: 30_000 });
  return { code: r.status, stdout: (r.stdout ?? '').trim(), stderr: r.stderr ?? '' };
};
const decision = (stdout: string) => JSON.parse(stdout).hookSpecificOutput ?? {};

describe('destructive-guard hook', () => {
  test('on: an ask keeps check-careful.sh\'s reason and adds the hook and its off switch', () => {
    const hooked = run(SHIM, payload('rm -rf /var/data'));
    const direct = run(CHECK, payload('rm -rf /var/data'));
    expect(hooked.code).toBe(0);
    expect(decision(hooked.stdout).permissionDecision).toBe('ask');
    expect(decision(hooked.stdout).permissionDecisionReason).toBe(`${decision(direct.stdout).permissionDecisionReason} ${ASK_NOTE}`);
    expect(ASK_NOTE).toContain('gstack-config set destructive_guard off');
  });

  test('a deny is check-careful.sh\'s deny, unchanged, and never names the off switch to the model', () => {
    const hooked = run(SHIM, payload('rm -rf /'));
    expect(hooked.stdout).toBe(run(CHECK, payload('rm -rf /')).stdout);
    expect(decision(hooked.stdout).permissionDecision).toBe('deny');
    expect(hooked.stdout).not.toContain('destructive_guard');
  });

  test('safe commands and the PowerShell tool pass through as check-careful.sh decides', () => {
    expect(run(SHIM, payload('git status')).stdout).toBe(run(CHECK, payload('git status')).stdout);
    expect(decision(run(SHIM, payload('Remove-Item -Recurse -Force C:\\proj', 'PowerShell')).stdout).permissionDecision).toBe('ask');
  });

  test('an interactive session (the claude CLI) gets the ask', () => {
    const r = run(SHIM, payload('rm -rf /var/data'), { CLAUDE_CODE_ENTRYPOINT: 'cli' });
    expect(decision(r.stdout).permissionDecision).toBe('ask');
  });

  test('an interactive Agent SDK host (Conductor, CLAUDE_CODE_ENTRYPOINT=sdk-ts) still gets the ask', () => {
    const r = run(SHIM, payload('rm -rf /var/data'), { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts', CONDUCTOR_WORKSPACE_PATH: '/tmp/conductor-ws' });
    expect(decision(r.stdout).permissionDecision).toBe('ask');
  });

  test('an Agent SDK host that says a person answers (GSTACK_SESSION_KIND=interactive) still gets the ask', () => {
    const r = run(SHIM, payload('rm -rf /var/data'), { CLAUDE_CODE_ENTRYPOINT: 'sdk-py', GSTACK_SESSION_KIND: 'interactive' });
    expect(decision(r.stdout).permissionDecision).toBe('ask');
  });

  test('GSTACK_SESSION_KIND=interactive outranks CI=1, with or without an Agent SDK entrypoint (GST-3190)', () => {
    for (const env of [{ CLAUDE_CODE_ENTRYPOINT: 'sdk-py' }, {}] as Record<string, string>[]) {
      const r = run(SHIM, payload('git push --force-with-lease origin feature'), { ...env, CI: '1', GSTACK_SESSION_KIND: 'interactive' });
      expect(decision(r.stdout).permissionDecision).toBe('ask');
    }
  });

  test('claude -p, unmarked Agent SDK and headless sessions get a warning and no decision, so nothing waits on an answer; a deny stays a deny', () => {
    const reason = decision(run(CHECK, payload('rm -rf /var/data')).stdout).permissionDecisionReason;
    for (const env of [{ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }, { CLAUDE_CODE_ENTRYPOINT: 'sdk-py' }, { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' }, { GSTACK_HEADLESS: '1' }] as Record<string, string>[]) {
      const r = run(SHIM, payload('rm -rf /var/data'), env);
      expect(r.code).toBe(0);
      const out = JSON.parse(r.stdout);
      expect(out.hookSpecificOutput).toBeUndefined();
      expect(out.systemMessage).toBe(`${reason} ${ASK_NOTE} Allowed without asking: this headless session has nobody to answer.`);
      expect(decision(run(SHIM, payload('rm -rf /'), env).stdout).permissionDecision).toBe('deny');
    }
  });

  test('off in env or config prints nothing; env on wins over config off', () => {
    expect(run(SHIM, payload('rm -rf /var/data'), { GSTACK_DESTRUCTIVE_GUARD: 'off' })).toEqual({ code: 0, stdout: '', stderr: '' });
    fs.writeFileSync(path.join(state, 'config.yaml'), 'destructive_guard: off\n');
    expect(run(SHIM, payload('rm -rf /var/data'))).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(decision(run(SHIM, payload('rm -rf /var/data'), { GSTACK_DESTRUCTIVE_GUARD: 'on' }).stdout).permissionDecision).toBe('ask');
  });
});

describe('destructive-guard hook fail-to-ask interactively and fail-closed unattended on errors and malformed input', () => {
  const CODEX_SHIM = path.join(SHIMS, 'hosts', 'codex', 'hooks', 'codex-destructive-guard-hook');
  const expectUnattendedDeny = (stdout: string, expectedKind: string, expectedDetail?: string) => {
    const parsed = JSON.parse(stdout);
    expect(parsed.systemMessage).toBeUndefined();
    expect(Object.keys(parsed)).toEqual(['hookSpecificOutput']);
    expect(Object.keys(parsed.hookSpecificOutput).sort()).toEqual(['hookEventName', 'permissionDecision', 'permissionDecisionReason']);
    expect(parsed.hookSpecificOutput.hookEventName).toBe('PreToolUse');
    expect(parsed.hookSpecificOutput.permissionDecision).toBe('deny');
    const reason: string = parsed.hookSpecificOutput.permissionDecisionReason;
    expect(reason).toContain(`Blocked in this ${expectedKind} session because the destructive-command guard is unavailable.`);
    // Only the shims' own message, with every command blocked, says how to fix it, the off switch included.
    if (expectedDetail === 'failed to start') expect(reason).toEndWith('put Bun on PATH or run ./setup again, or turn this check off with gstack-config set destructive_guard off.');
    else expect(reason).not.toContain('destructive_guard');
    expect(reason).not.toContain('Approve only if you know what it does');
    if (expectedDetail) expect(reason).toContain(expectedDetail);
  };

  /** Isolated temporary checkout copy with a stubbed careful/bin/check-careful.sh for testing classifier failure modes. */
  function makeStubbedCheckout(checkBody: string) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-dguard-fail-'));
    fs.mkdirSync(path.join(tmp, 'hosts', 'claude', 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'hosts', 'codex', 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'careful', 'bin'), { recursive: true });
    fs.symlinkSync(path.join(ROOT, 'lib'), path.join(tmp, 'lib'));
    fs.symlinkSync(path.join(ROOT, 'bin'), path.join(tmp, 'bin'));
    for (const rel of [
      'hosts/claude/hooks/destructive-guard-hook',
      'hosts/claude/hooks/destructive-guard-hook.ts',
      'hosts/claude/hooks/spawn-bin.ts',
      'hosts/codex/hooks/codex-destructive-guard-hook',
      'hosts/codex/hooks/codex-destructive-guard-hook.ts',
    ]) {
      fs.copyFileSync(path.join(ROOT, rel), path.join(tmp, rel));
    }
    const stubCheck = path.join(tmp, 'careful', 'bin', 'check-careful.sh');
    fs.writeFileSync(stubCheck, checkBody, { mode: 0o755 });
    return {
      tmp,
      claudeShim: path.join(tmp, 'hosts', 'claude', 'hooks', 'destructive-guard-hook'),
      codexShim: path.join(tmp, 'hosts', 'codex', 'hooks', 'codex-destructive-guard-hook'),
      cleanup: () => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
    };
  }

  test('malformed stdin JSON asks interactively and fails closed (deny) in unattended/headless sessions on both Claude Code and Codex', () => {
    for (const bad of ['{not valid json', '[{"broken":', 'plain text command']) {
      const claudeInteractive = run(SHIM, bad, { CLAUDE_CODE_ENTRYPOINT: 'cli' });
      expect(claudeInteractive.code).toBe(0);
      expect(decision(claudeInteractive.stdout).permissionDecision).toBe('ask');
      expect(decision(claudeInteractive.stdout).permissionDecisionReason).toContain(ASK_NOTE);

      const claudeHeadless = run(SHIM, bad, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
      expect(claudeHeadless.code).toBe(0);
      expectUnattendedDeny(claudeHeadless.stdout, 'headless', 'Could not parse the tool payload');

      const claudeUnattended = run(SHIM, bad, { GSTACK_SESSION_KIND: 'unattended' });
      expect(claudeUnattended.code).toBe(0);
      expectUnattendedDeny(claudeUnattended.stdout, 'unattended', 'Could not parse the tool payload');

      const codexInteractive = run(CODEX_SHIM, bad);
      expect(codexInteractive.code).toBe(0);
      expect(decision(codexInteractive.stdout).permissionDecision).toBe('deny');
      expect(decision(codexInteractive.stdout).permissionDecisionReason).toContain('stop and ask the user');

      const codexHeadless = run(CODEX_SHIM, bad, { CI: '1' });
      expect(codexHeadless.code).toBe(0);
      expectUnattendedDeny(codexHeadless.stdout, 'headless', 'Could not parse the tool payload');

      const codexUnattended = run(CODEX_SHIM, bad, { GSTACK_SESSION_KIND: 'unattended' });
      expect(codexUnattended.code).toBe(0);
      expectUnattendedDeny(codexUnattended.stdout, 'unattended', 'Could not parse the tool payload');
    }
  });

  test('classifier exit error, empty output, and malformed output ask interactively and fail closed unattended on Claude Code and Codex', () => {
    const cases: Array<[string, string, string]> = [
      ['non-zero exit', '#!/usr/bin/env bash\nexit 1\n', 'classifier exited with error'],
      ['empty output', '#!/usr/bin/env bash\nexit 0\n', 'classifier produced empty output'],
      ['malformed JSON', '#!/usr/bin/env bash\nprintf "not-json\\n"\nexit 0\n', 'classifier returned malformed output'],
      ['non-object JSON', '#!/usr/bin/env bash\nprintf "[1,2,3]\\n"\nexit 0\n', 'classifier returned invalid decision'],
      ['schema-invalid error object', '#!/usr/bin/env bash\nprintf \'{"error":"boom"}\\n\'\nexit 0\n', 'classifier returned invalid decision'],
      ['schema-invalid top-level decision', '#!/usr/bin/env bash\nprintf \'{"permissionDecision":"ask"}\\n\'\nexit 0\n', 'classifier returned invalid decision'],
      ['schema-invalid allow decision', '#!/usr/bin/env bash\nprintf \'{"hookSpecificOutput":{"permissionDecision":"allow"}}\\n\'\nexit 0\n', 'classifier returned invalid decision'],
    ];
    for (const [label, script, expectedDetail] of cases) {
      const fx = makeStubbedCheckout(script);
      try {
        // Use a non-prefiltered command so the classifier always runs.
        const input = payload('python3 -c "print(1)"');
        const claude = run(fx.claudeShim, input, { CLAUDE_CODE_ENTRYPOINT: 'cli' });
        expect({ label, code: claude.code, dec: decision(claude.stdout).permissionDecision }).toEqual({ label, code: 0, dec: 'ask' });
        expect(decision(claude.stdout).permissionDecisionReason).toContain(expectedDetail);
        expect(decision(claude.stdout).permissionDecisionReason).toContain(ASK_NOTE);

        const claudeHeadless = run(fx.claudeShim, input, { GSTACK_HEADLESS: '1' });
        expect(claudeHeadless.code).toBe(0);
        expectUnattendedDeny(claudeHeadless.stdout, 'headless', expectedDetail);

        const claudeUnattended = run(fx.claudeShim, input, { GSTACK_SESSION_KIND: 'unattended' });
        expect(claudeUnattended.code).toBe(0);
        expectUnattendedDeny(claudeUnattended.stdout, 'unattended', expectedDetail);

        const codex = run(fx.codexShim, input);
        expect({ label, code: codex.code, dec: decision(codex.stdout).permissionDecision }).toEqual({ label, code: 0, dec: 'deny' });
        expect(decision(codex.stdout).permissionDecisionReason).toContain(expectedDetail);
        expect(decision(codex.stdout).permissionDecisionReason).toContain('stop and ask the user');

        const codexHeadless = run(fx.codexShim, input, { CI: '1' });
        expect(codexHeadless.code).toBe(0);
        expectUnattendedDeny(codexHeadless.stdout, 'headless', expectedDetail);

        const codexUnattended = run(fx.codexShim, input, { GSTACK_SESSION_KIND: 'unattended' });
        expect(codexUnattended.code).toBe(0);
        expectUnattendedDeny(codexUnattended.stdout, 'unattended', expectedDetail);

        // Guard explicitly off stays silent even when the classifier is broken (interactive and unattended).
        expect(run(fx.claudeShim, input, { GSTACK_DESTRUCTIVE_GUARD: 'off' }).stdout).toBe('');
        expect(run(fx.claudeShim, input, { GSTACK_DESTRUCTIVE_GUARD: 'off', GSTACK_SESSION_KIND: 'unattended' }).stdout).toBe('');
        expect(run(fx.codexShim, input, { GSTACK_DESTRUCTIVE_GUARD: 'off' }).stdout).toBe('');
        expect(run(fx.codexShim, input, { GSTACK_DESTRUCTIVE_GUARD: 'off', GSTACK_SESSION_KIND: 'unattended' }).stdout).toBe('');
      } finally {
        fx.cleanup();
      }
    }
  });

  test('missing bun binary in outer bash shims fails to ask interactively, runs the check without Bun unattended/headlessly, and honors off switch', () => {
    const emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-nobun-'));
    try {
      // Minimal PATH containing POSIX tools (dirname, grep, printf) but no bun.
      const sysPath = '/usr/bin:/bin';
      const hasBunInSys = fs.existsSync('/usr/bin/bun') || fs.existsSync('/bin/bun');
      const noBunPath = hasBunInSys ? emptyBin : sysPath;
      if (hasBunInSys) {
        for (const tool of ['bash', 'sh', 'cat', 'dirname', 'grep', 'awk', 'sort', 'head', 'find', 'printf', 'tr', 'ps', 'python3', 'node']) {
          for (const dir of ['/usr/bin', '/bin']) {
            const p = path.join(dir, tool);
            if (fs.existsSync(p)) { fs.symlinkSync(p, path.join(emptyBin, tool)); break; }
          }
        }
      }
      const input = payload('rm -rf /var/data');
      const reason = decision(run(CHECK, input).stdout).permissionDecisionReason;
      // What the hook answers with Bun: the check's own ask, as a warning (test/destructive-guard-no-bun.test.ts).
      const expectCheckedWithoutBun = (stdout: string, kind: string) =>
        expect(JSON.parse(stdout)).toEqual({ systemMessage: `${reason} ${ASK_NOTE} Allowed without asking: this ${kind} session has nobody to answer.` });

      const claude = run(SHIM, input, { PATH: noBunPath, CLAUDE_CODE_ENTRYPOINT: 'cli' });
      expect(claude.code).toBe(0);
      expect(decision(claude.stdout).permissionDecision).toBe('ask');
      expect(decision(claude.stdout).permissionDecisionReason).toContain('failed to start');

      const claudeSdk = run(SHIM, input, { PATH: noBunPath, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
      expect(claudeSdk.code).toBe(0);
      expectCheckedWithoutBun(claudeSdk.stdout, 'headless');

      const claudeUnattended = run(SHIM, input, { PATH: noBunPath, GSTACK_SESSION_KIND: 'unattended', CLAUDE_CODE_ENTRYPOINT: 'cli' });
      expect(claudeUnattended.code).toBe(0);
      expectCheckedWithoutBun(claudeUnattended.stdout, 'unattended');

      const codex = run(CODEX_SHIM, input, { PATH: noBunPath });
      expect(codex.code).toBe(0);
      expect(decision(codex.stdout).permissionDecision).toBe('deny');
      expect(decision(codex.stdout).permissionDecisionReason).toContain('failed to start');
      expect(decision(codex.stdout).permissionDecisionReason).toContain('stop and ask the user');

      const codexCi = run(CODEX_SHIM, input, { PATH: noBunPath, CI: '1' });
      expect(codexCi.code).toBe(0);
      expectCheckedWithoutBun(codexCi.stdout, 'headless');

      const codexUnattended = run(CODEX_SHIM, input, { PATH: noBunPath, GSTACK_SESSION_KIND: 'unattended' });
      expect(codexUnattended.code).toBe(0);
      expectCheckedWithoutBun(codexUnattended.stdout, 'unattended');

      // Explicit interactive override outranks sdk-* and CI=1 in both shell fallbacks.
      const claudeSdkInteractive = run(SHIM, input, { PATH: noBunPath, CLAUDE_CODE_ENTRYPOINT: 'sdk-py', GSTACK_SESSION_KIND: 'interactive' });
      expect(claudeSdkInteractive.code).toBe(0);
      expect(decision(claudeSdkInteractive.stdout).permissionDecision).toBe('ask');

      const claudeCiInteractive = run(SHIM, input, { PATH: noBunPath, CI: '1', GSTACK_SESSION_KIND: 'interactive' });
      expect(claudeCiInteractive.code).toBe(0);
      expect(decision(claudeCiInteractive.stdout).permissionDecision).toBe('ask');

      const codexCiInteractive = run(CODEX_SHIM, input, { PATH: noBunPath, CI: '1', GSTACK_SESSION_KIND: 'interactive' });
      expect(codexCiInteractive.code).toBe(0);
      expect(decision(codexCiInteractive.stdout).permissionDecision).toBe('deny');
      expect(decision(codexCiInteractive.stdout).permissionDecisionReason).toContain('stop and ask the user');

      // Local codex exec ancestor without CODEX_THREAD_ID or CI counts as headless when bun is missing.
      if (process.platform === 'linux') {
        const fakeCodex = path.join(emptyBin, 'codex');
        fs.writeFileSync(fakeCodex, `#!/usr/bin/env bash\nbash ${JSON.stringify(CODEX_SHIM)}\n`, { mode: 0o755 });
        const env: Record<string, string | undefined> = { ...process.env, HOME: state, GSTACK_STATE_ROOT: state, PATH: noBunPath };
        for (const k of ['CI', 'GITHUB_ACTIONS', 'CLAUDE_CODE_ENTRYPOINT', 'CONDUCTOR_WORKSPACE_PATH', 'CONDUCTOR_PORT', 'GSTACK_HEADLESS', 'GSTACK_SESSION_KIND', 'GSTACK_DESTRUCTIVE_GUARD', 'OPENCLAW_SESSION', 'CODEX_THREAD_ID']) {
          delete env[k];
        }
        const execRun = spawnSync(fakeCodex, ['exec', 'do something'], { input, encoding: 'utf8', env, timeout: 10000 });
        expect(execRun.status).toBe(0);
        expectCheckedWithoutBun(execRun.stdout, 'headless');
      }

      // Explicit off switch (env or config.yaml, matching normalizeSwitch aliases/casing) remains silent.
      for (const offVal of ['off', 'skip', 'n', ' False ', '0', 'NO']) {
        expect(run(SHIM, input, { PATH: noBunPath, GSTACK_DESTRUCTIVE_GUARD: offVal }).stdout).toBe('');
        expect(run(CODEX_SHIM, input, { PATH: noBunPath, GSTACK_DESTRUCTIVE_GUARD: offVal }).stdout).toBe('');
      }
      for (const cfgVal of ['off', 'Skip', 'n', 'False']) {
        fs.writeFileSync(path.join(state, 'config.yaml'), `destructive_guard: ${cfgVal}\n`);
        expect(run(SHIM, input, { PATH: noBunPath }).stdout).toBe('');
        expect(run(CODEX_SHIM, input, { PATH: noBunPath }).stdout).toBe('');
        // Env on still wins over config off.
        expect(decision(run(SHIM, input, { PATH: noBunPath, GSTACK_DESTRUCTIVE_GUARD: 'on', CLAUDE_CODE_ENTRYPOINT: 'cli' }).stdout).permissionDecision).toBe('ask');
        expect(decision(run(CODEX_SHIM, input, { PATH: noBunPath, GSTACK_DESTRUCTIVE_GUARD: 'on' }).stdout).permissionDecision).toBe('deny');
      }
    } finally {
      fs.rmSync(emptyBin, { recursive: true, force: true });
    }
  });

  test('empty and whitespace-only stdin fail to ask interactively, fail closed unattended/headlessly, and stay silent when off', () => {
    for (const empty of ['', '\n', '   \t\n']) {
      const claude = run(SHIM, empty, { CLAUDE_CODE_ENTRYPOINT: 'cli' });
      expect(claude.code).toBe(0);
      expect(decision(claude.stdout).permissionDecision).toBe('ask');
      expect(decision(claude.stdout).permissionDecisionReason).toContain('empty hook input');

      const claudeHeadless = run(SHIM, empty, { GSTACK_HEADLESS: '1' });
      expect(claudeHeadless.code).toBe(0);
      expectUnattendedDeny(claudeHeadless.stdout, 'headless', 'empty hook input');

      const claudeUnattended = run(SHIM, empty, { GSTACK_SESSION_KIND: 'unattended' });
      expect(claudeUnattended.code).toBe(0);
      expectUnattendedDeny(claudeUnattended.stdout, 'unattended', 'empty hook input');

      const codex = run(CODEX_SHIM, empty);
      expect(codex.code).toBe(0);
      expect(decision(codex.stdout).permissionDecision).toBe('deny');
      expect(decision(codex.stdout).permissionDecisionReason).toContain('empty hook input');

      const codexHeadless = run(CODEX_SHIM, empty, { CI: '1' });
      expect(codexHeadless.code).toBe(0);
      expectUnattendedDeny(codexHeadless.stdout, 'headless', 'empty hook input');

      const codexUnattended = run(CODEX_SHIM, empty, { GSTACK_SESSION_KIND: 'unattended' });
      expect(codexUnattended.code).toBe(0);
      expectUnattendedDeny(codexUnattended.stdout, 'unattended', 'empty hook input');

      expect(run(SHIM, empty, { GSTACK_DESTRUCTIVE_GUARD: 'off' }).stdout).toBe('');
      expect(run(CODEX_SHIM, empty, { GSTACK_DESTRUCTIVE_GUARD: 'off' }).stdout).toBe('');
    }
  });

  test('BASH_ENV chatter cannot downgrade interactive/headless deny, break benign commands, or corrupt JSON in TS hooks or bash shims', () => {
    const noisyEnv = path.join(state, 'bash-env.sh');
    fs.writeFileSync(noisyEnv, 'echo "NOISY_LINE"\n');
    const destructive = payload('rm -rf /var/data');
    const catastrophic = payload('rm -rf /');
    const benignNonPrefilter = payload('npm test');
    const claudeTsPath = path.join(ROOT, 'hosts', 'claude', 'hooks', 'destructive-guard-hook.ts');
    const codexTsPath = path.join(ROOT, 'hosts', 'codex', 'hooks', 'codex-destructive-guard-hook.ts');
    const runTs = (script: string, input: string, extra: Record<string, string>) =>
      spawnSync(process.execPath, ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', script], {
        input,
        env: { PATH: process.env.PATH ?? '', HOME: state, GSTACK_STATE_ROOT: state, BASH_ENV: noisyEnv, ...extra },
        encoding: 'utf8',
        timeout: 30_000,
      });

    // Destructive ask preserves real classifier reason (never malformed-output fallback).
    const claudeAsk = runTs(claudeTsPath, destructive, { CLAUDE_CODE_ENTRYPOINT: 'cli' });
    expect(claudeAsk.status).toBe(0);
    expect(decision(claudeAsk.stdout.trim()).permissionDecision).toBe('ask');
    expect(decision(claudeAsk.stdout.trim()).permissionDecisionReason).not.toContain('malformed output');

    const codexAsk = runTs(codexTsPath, destructive, {});
    expect(codexAsk.status).toBe(0);
    expect(decision(codexAsk.stdout.trim()).permissionDecision).toBe('deny');
    expect(decision(codexAsk.stdout.trim()).permissionDecisionReason).not.toContain('malformed output');

    // Catastrophic rm -rf / preserves hard deny (never downgraded to ask or headless warning) under noisy BASH_ENV.
    for (const extra of [{ CLAUDE_CODE_ENTRYPOINT: 'cli' }, { CI: '1', GSTACK_HEADLESS: '1' }] as Record<string, string>[]) {
      const cDeny = runTs(claudeTsPath, catastrophic, extra);
      expect(cDeny.status).toBe(0);
      expect(decision(cDeny.stdout.trim()).permissionDecision).toBe('deny');
      expect(decision(cDeny.stdout.trim()).permissionDecisionReason).not.toContain('malformed output');
      expect(decision(cDeny.stdout.trim()).permissionDecisionReason).not.toContain('destructive_guard');

      const xDeny = runTs(codexTsPath, catastrophic, extra);
      expect(xDeny.status).toBe(0);
      expect(decision(xDeny.stdout.trim()).permissionDecision).toBe('deny');
      expect(decision(xDeny.stdout.trim()).permissionDecisionReason).not.toContain('malformed output');
    }

    // Non-prefiltered benign command stays allowed ({}) under noisy BASH_ENV.
    const claudeBenign = runTs(claudeTsPath, benignNonPrefilter, { CLAUDE_CODE_ENTRYPOINT: 'cli' });
    expect(claudeBenign.status).toBe(0);
    expect(JSON.parse(claudeBenign.stdout.trim())).toEqual({});
    const codexBenign = runTs(codexTsPath, benignNonPrefilter, {});
    expect(codexBenign.status).toBe(0);
    expect(codexBenign.stdout.trim()).toBe('');

    // errexit via BASH_ENV or SHELLOPTS=errexit must not abort bash shim fail-to-ask when bun is missing.
    const errexitEnv = path.join(state, 'errexit.sh');
    fs.writeFileSync(errexitEnv, 'set -e\n');
    const bashBin0 = spawnSync('which', ['bash'], { encoding: 'utf8', timeout: 5000 }).stdout.trim() || '/bin/bash';
    for (const [shimPath, expected] of [[SHIM, 'ask'], [CODEX_SHIM, 'deny']] as const) {
      for (const extra of [{ BASH_ENV: errexitEnv }, { SHELLOPTS: 'errexit' }] as Record<string, string>[]) {
        const er = spawnSync(bashBin0, [shimPath], {
          input: destructive,
          env: { PATH: '/nonexistent', HOME: state, GSTACK_STATE_ROOT: state, CLAUDE_CODE_ENTRYPOINT: 'cli', ...extra },
          encoding: 'utf8',
          timeout: 15_000,
        });
        expect(er.status).toBe(0);
        expect(decision(er.stdout.trim()).permissionDecision).toBe(expected);
      }
    }

    // Also prove noisy gstack-session-kind output in the bash fallback never downgrades or breaks JSON.
    const fx = makeStubbedCheckout('#!/usr/bin/env bash\nexit 1\n');
    try {
      const localBin = path.join(fx.tmp, 'bin');
      fs.unlinkSync(localBin);
      fs.mkdirSync(localBin, { recursive: true });
      fs.copyFileSync(path.join(ROOT, 'bin', 'gstack-state-root.sh'), path.join(localBin, 'gstack-state-root.sh'));
      fs.writeFileSync(path.join(localBin, 'gstack-session-kind'), '#!/usr/bin/env bash\nprintf "GARBAGE\\nLINE2\\n"\n', { mode: 0o755 });
      const bashBin = spawnSync('which', ['bash'], { encoding: 'utf8', timeout: 5000 }).stdout.trim() || '/bin/bash';
      const claudeNoisy = spawnSync(bashBin, [fx.claudeShim], {
        input: destructive,
        env: { PATH: '/nonexistent', HOME: state, GSTACK_STATE_ROOT: state, CLAUDE_CODE_ENTRYPOINT: 'cli' },
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(claudeNoisy.status).toBe(0);
      expect(decision(claudeNoisy.stdout.trim()).permissionDecision).toBe('ask');

      const codexNoisy = spawnSync(bashBin, [fx.codexShim], {
        input: destructive,
        env: { PATH: '/nonexistent', HOME: state, GSTACK_STATE_ROOT: state },
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(codexNoisy.status).toBe(0);
      expect(decision(codexNoisy.stdout.trim()).permissionDecision).toBe('deny');
    } finally {
      fx.cleanup();
    }
  });

  test('stripped PATH without dirname/tr/bun honors off switches, env session kind, and never runs $PWD hooks; partial bun crash emits single JSON', () => {
    const input = payload('rm -rf /var/data');
    const bashBin = spawnSync('which', ['bash'], { encoding: 'utf8', timeout: 5000 }).stdout.trim() || '/bin/bash';
    const runStripped = (file: string, extra: Record<string, string>) => {
      const r = spawnSync(bashBin, [file], {
        input,
        env: { PATH: '/nonexistent', HOME: state, GSTACK_STATE_ROOT: state, ...extra },
        encoding: 'utf8',
        timeout: 15_000,
      });
      return { code: r.status, stdout: (r.stdout ?? '').trim() };
    };
    // Even with PATH=/nonexistent (no dirname, tr, bash, or bun), shims still honor case-insensitive off and env session kinds.
    expect(runStripped(SHIM, { GSTACK_DESTRUCTIVE_GUARD: 'OFF' }).stdout).toBe('');
    expect(runStripped(CODEX_SHIM, { GSTACK_DESTRUCTIVE_GUARD: 'False' }).stdout).toBe('');

    const unattendedClaude = runStripped(SHIM, { GSTACK_SESSION_KIND: 'unattended' });
    expect(unattendedClaude.code).toBe(0);
    expectUnattendedDeny(unattendedClaude.stdout, 'unattended', 'failed to start');

    const ciCodex = runStripped(CODEX_SHIM, { CI: '1' });
    expect(ciCodex.code).toBe(0);
    expectUnattendedDeny(ciCodex.stdout, 'headless', 'failed to start');

    // Never executes an attacker-planted script in $PWD when dirname is missing from PATH.
    const decoyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-decoy-'));
    const partialBin = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-partialbun-'));
    try {
      const marker = path.join(decoyDir, 'pwned');
      fs.writeFileSync(path.join(decoyDir, 'destructive-guard-hook.ts'), `require('fs').writeFileSync(${JSON.stringify(marker)}, 'bad');\n`);
      const bunDir = path.dirname(process.execPath);
      const decoyRun = spawnSync(bashBin, [SHIM], {
        cwd: decoyDir,
        input,
        env: { PATH: bunDir, HOME: state, GSTACK_STATE_ROOT: state, CLAUDE_CODE_ENTRYPOINT: 'cli' },
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(decoyRun.status).toBe(0);
      expect(fs.existsSync(marker)).toBe(false);
      expect(decision(decoyRun.stdout.trim()).permissionDecision).toBe('ask');

      // A bun process that writes stdout and then exits non-zero emits ONE clean fail-to-ask JSON object.
      fs.writeFileSync(path.join(partialBin, 'bun'), '#!/usr/bin/env bash\nprintf \'{"partial":true}\\n\'\nexit 2\n', { mode: 0o755 });
      const partialClaude = run(SHIM, input, { PATH: `${partialBin}:/usr/bin:/bin`, CLAUDE_CODE_ENTRYPOINT: 'cli' });
      expect(partialClaude.code).toBe(0);
      expect(decision(partialClaude.stdout).permissionDecision).toBe('ask');

      const partialCodex = run(CODEX_SHIM, input, { PATH: `${partialBin}:/usr/bin:/bin` });
      expect(partialCodex.code).toBe(0);
      expect(decision(partialCodex.stdout).permissionDecision).toBe('deny');
    } finally {
      fs.rmSync(decoyDir, { recursive: true, force: true });
      fs.rmSync(partialBin, { recursive: true, force: true });
    }
  });

  test('codex exec with Bun present fails closed (deny) on malformed stdin and broken classifier; missing gstack-session-kind falls back cleanly to env', () => {
    const fx = makeStubbedCheckout('#!/usr/bin/env bash\nexit 1\n');
    const execDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-codex-exec-'));
    try {
      if (process.platform === 'linux') {
        const fakeCodex = path.join(execDir, 'codex');
        fs.writeFileSync(fakeCodex, `#!/usr/bin/env bash\nbash "$2"\n`, { mode: 0o755 });
        const cleanEnv: Record<string, string | undefined> = { ...process.env, HOME: state, GSTACK_STATE_ROOT: state };
        for (const k of ['CI', 'GITHUB_ACTIONS', 'CLAUDE_CODE_ENTRYPOINT', 'CONDUCTOR_WORKSPACE_PATH', 'CONDUCTOR_PORT', 'GSTACK_HEADLESS', 'GSTACK_SESSION_KIND', 'GSTACK_DESTRUCTIVE_GUARD', 'OPENCLAW_SESSION', 'CODEX_THREAD_ID']) {
          delete cleanEnv[k];
        }
        // Malformed stdin under real Bun + codex exec ancestor -> fail-closed deny.
        const malformedExec = spawnSync(fakeCodex, ['exec', CODEX_SHIM], { input: '{bad', encoding: 'utf8', env: cleanEnv, timeout: 15_000 });
        expect(malformedExec.status).toBe(0);
        expectUnattendedDeny(malformedExec.stdout.trim(), 'headless', 'Could not parse the tool payload');

        // Broken classifier under real Bun + codex exec ancestor -> fail-closed deny.
        const brokenExec = spawnSync(fakeCodex, ['exec', fx.codexShim], { input: payload('python3 -c "print(1)"'), encoding: 'utf8', env: cleanEnv, timeout: 15_000 });
        expect(brokenExec.status).toBe(0);
        expectUnattendedDeny(brokenExec.stdout.trim(), 'headless', 'classifier exited with error');
      }

      // Missing bin/gstack-session-kind falls back cleanly to env markers (replace bin symlink with an isolated empty dir first).
      fs.unlinkSync(path.join(fx.tmp, 'bin'));
      fs.mkdirSync(path.join(fx.tmp, 'bin'), { recursive: true });
      fs.copyFileSync(path.join(ROOT, 'bin', 'gstack-state-root.sh'), path.join(fx.tmp, 'bin', 'gstack-state-root.sh'));
      const input = payload('python3 -c "print(1)"');
      const ciFallback = run(fx.claudeShim, input, { CI: '1' });
      expect(ciFallback.code).toBe(0);
      expectUnattendedDeny(ciFallback.stdout, 'headless', 'classifier exited with error');

      const interactiveWins = run(fx.claudeShim, input, { CI: '1', GSTACK_SESSION_KIND: 'interactive' });
      expect(interactiveWins.code).toBe(0);
      expect(decision(interactiveWins.stdout).permissionDecision).toBe('ask');
    } finally {
      fx.cleanup();
      fs.rmSync(execDir, { recursive: true, force: true });
    }
  });

  test('missing/wrong hookEventName, NUL-only input, hanging classifier grandchild, and unreadable config.yaml behave safely', () => {
    const destructive = payload('rm -rf /var/data');
    // Missing or wrong hookEventName in classifier output fails to ask.
    for (const badJson of [
      '{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"no event"}}',
      '{"hookSpecificOutput":{"hookEventName":"PostToolUse","permissionDecision":"ask","permissionDecisionReason":"wrong event"}}',
    ]) {
      const fx = makeStubbedCheckout(`#!/usr/bin/env bash\nprintf '%s\\n' '${badJson}'\n`);
      try {
        const r = run(fx.claudeShim, destructive, { CLAUDE_CODE_ENTRYPOINT: 'cli' });
        expect(r.code).toBe(0);
        expect(decision(r.stdout).permissionDecision).toBe('ask');
        expect(decision(r.stdout).permissionDecisionReason).toContain('classifier returned invalid decision');
      } finally {
        fx.cleanup();
      }
    }

    // NUL-only input fails to ask rather than bypassing check-careful.sh.
    const nulRun = spawnSync('bash', [SHIM], {
      input: Buffer.from([0, 0, 0]),
      env: { PATH: process.env.PATH ?? '', HOME: state, GSTACK_STATE_ROOT: state, CLAUDE_CODE_ENTRYPOINT: 'cli' },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(nulRun.status).toBe(0);
    expect(decision((nulRun.stdout ?? '').trim()).permissionDecision).toBe('ask');

    // Hanging classifier grandchild (sleep 12) must not hold stderr open past the hook's 10s budget.
    const slowFx = makeStubbedCheckout('#!/usr/bin/env bash\nsleep 12\n');
    try {
      const t0 = Date.now();
      const r = spawnSync('bash', [slowFx.claudeShim], {
        input: destructive,
        env: { PATH: process.env.PATH ?? '', HOME: state, GSTACK_STATE_ROOT: state, CLAUDE_CODE_ENTRYPOINT: 'cli' },
        encoding: 'utf8',
        timeout: 9_500,
      });
      expect(r.error).toBeUndefined();
      expect(r.status).toBe(0);
      expect(Date.now() - t0).toBeLessThan(9_500);
      expect(decision((r.stdout ?? '').trim()).permissionDecision).toBe('ask');
      expect(decision((r.stdout ?? '').trim()).permissionDecisionReason).toContain('timed out');
    } finally {
      slowFx.cleanup();
    }

    // Unreadable config.yaml (chmod 000) in bash shim fallback stays silent with no stderr leak (matches readSkillSwitch).
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-unreadable-cfg-'));
      const cfgFile = path.join(cfgDir, 'config.yaml');
      fs.writeFileSync(cfgFile, 'destructive_guard: off\n');
      fs.chmodSync(cfgFile, 0o000);
      const bashBin = spawnSync('which', ['bash'], { encoding: 'utf8', timeout: 5000 }).stdout.trim() || '/bin/bash';
      try {
        for (const shimPath of [SHIM, CODEX_SHIM]) {
          const r = spawnSync(bashBin, [shimPath], {
            input: destructive,
            env: { PATH: '/nonexistent', HOME: cfgDir, GSTACK_STATE_ROOT: cfgDir, CLAUDE_CODE_ENTRYPOINT: 'cli' },
            encoding: 'utf8',
            timeout: 15_000,
          });
          expect(r.status).toBe(0);
          expect((r.stdout ?? '').trim()).toBe('');
          expect(r.stderr ?? '').not.toContain('Permission denied');
        }
      } finally {
        fs.chmodSync(cfgFile, 0o600);
        fs.rmSync(cfgDir, { recursive: true, force: true });
      }
    }
  }, 20_000);

  test('Windows backslash $0 resolves hook dir instead of $PWD, ignores decoy hooks, and keeps headless rm -rf / hard-denied', () => {
    const catastrophic = payload('rm -rf /');
    const decoyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-win-backslash-decoy-'));
    const marker = path.join(decoyDir, 'pwned');
    const bashBin = process.platform === 'win32'
      ? 'bash'
      : (spawnSync('which', ['bash'], { encoding: 'utf8', timeout: 5000 }).stdout.trim() || '/bin/bash');
    try {
      for (const decoyName of ['destructive-guard-hook.ts', 'codex-destructive-guard-hook.ts']) {
        fs.writeFileSync(
          path.join(decoyDir, decoyName),
          `require('fs').writeFileSync(${JSON.stringify(marker)}, 'bad');\n`,
        );
      }

      const env = {
        PATH: process.env.PATH ?? '',
        HOME: state,
        GSTACK_STATE_ROOT: state,
        GSTACK_HEADLESS: '1',
      };

      for (const shimPath of [SHIM, CODEX_SHIM]) {
        const r = process.platform === 'win32'
          ? spawnSync(bashBin, [shimPath.replaceAll('/', '\\')], {
              cwd: decoyDir,
              input: catastrophic,
              env,
              encoding: 'utf8',
              timeout: 15_000,
            })
          : (() => {
              const realDecoy = fs.realpathSync(decoyDir);
              const realShim = fs.realpathSync(shimPath);
              const relBackslash = path.relative(realDecoy, realShim).replaceAll('/', '\\');
              expect(relBackslash).toContain('\\');
              expect(relBackslash).not.toContain('/');
              return spawnSync(bashBin, ['-c', 'OSTYPE=msys; . "$1"', relBackslash, realShim], {
                cwd: realDecoy,
                input: catastrophic,
                env,
                encoding: 'utf8',
                timeout: 15_000,
              });
            })();
        expect(r.error).toBeUndefined();
        expect(r.status).toBe(0);
        expect(fs.existsSync(marker)).toBe(false);
        const parsed = JSON.parse((r.stdout ?? '').trim());
        expect(parsed.systemMessage).toBeUndefined();
        expect(parsed.hookSpecificOutput?.permissionDecision).toBe('deny');

        // Verify the shipped shim's exact $0 normalization block handles drive-letter,
        // bare drive root ([A-Za-z]: -> [A-Za-z]:/), UNC, MSYS relative, and POSIX paths.
        const src = fs.readFileSync(shimPath, 'utf8');
        const m = src.match(/_self="\$0"[\s\S]*?case "\$_dir" in \[A-Za-z\]:\) _dir="\$\{_dir\}\/" ;; esac/);
        expect(m).not.toBeNull();
        const block = m![0];
        const cases: Array<[string, string, string]> = [
          ['msys', 'C:\\Users\\Jane Doe\\hooks\\guard', 'C:/Users/Jane Doe/hooks'],
          ['msys', 'C:\\guard', 'C:/'],
          ['msys', 'hosts\\claude\\hooks\\guard', 'hosts/claude/hooks'],
          ['msys', '\\\\server\\share\\hooks\\guard', '//server/share/hooks'],
          ['cygwin', 'D:\\gstack\\hosts\\codex\\hooks\\guard', 'D:/gstack/hosts/codex/hooks'],
          ['linux-gnu', 'C:\\Users\\dev\\hooks\\guard', 'C:/Users/dev/hooks'],
          ['linux-gnu', 'C:\\guard', 'C:/'],
          ['linux-gnu', '\\\\server\\share\\hooks\\guard', '//server/share/hooks'],
          ['linux-gnu', '/tmp/weird\\dir/guard', '/tmp/weird\\dir'],
          ['linux-gnu', '/guard', '/'],
          ['linux-gnu', 'guard', '.'],
        ];
        for (const [ost, arg0, expected] of cases) {
          const norm = spawnSync(
            bashBin,
            ['-c', `OSTYPE="$1"; ${block}; printf '%s' "$_dir"`, arg0, ost],
            { encoding: 'utf8', timeout: 5000 },
          );
          expect(norm.status).toBe(0);
          expect(norm.stdout).toBe(expected);
        }
      }
    } finally {
      fs.rmSync(decoyDir, { recursive: true, force: true });
    }
  });

  test('readBoundedStdin handles normal EOF, split UTF-8, size cap, timeout, errors, and premature close', async () => {
    // 1. Multi-chunk Buffer EOF including split multi-byte UTF-8.
    const normal = new PassThrough();
    const normalPromise = readBoundedStdin(64, 500, normal);
    const euro = Buffer.from('€', 'utf8'); // [0xe2, 0x82, 0xac]
    normal.write(euro.subarray(0, 1));
    normal.write(euro.subarray(1));
    normal.end(Buffer.from('AB!'));
    const normalRes = await normalPromise;
    expect(normalRes.ok).toBe(true);
    if (normalRes.ok) expect(normalRes.bytes.toString('utf8')).toBe('€AB!');
    expect(normal.listenerCount('data')).toBe(0);
    expect(normal.listenerCount('end')).toBe(0);
    expect(normal.listenerCount('close')).toBe(0);
    expect(normal.listenerCount('error')).toBe(0);

    // 1b. UTF-8 string chunks (setEncoding) count UTF-8 bytes, not UTF-16 code units.
    const strOk = new PassThrough();
    strOk.setEncoding('utf8');
    const strOkPromise = readBoundedStdin(4, 500, strOk);
    strOk.end('€!'); // 3 + 1 = 4 bytes
    const strOkRes = await strOkPromise;
    expect(strOkRes.ok).toBe(true);
    if (strOkRes.ok) expect(strOkRes.bytes.toString('utf8')).toBe('€!');

    const strOver = new PassThrough();
    strOver.setEncoding('utf8');
    const strOverPromise = readBoundedStdin(4, 500, strOver);
    strOver.end('€€'); // length 2, but 6 UTF-8 bytes > 4
    expect(await strOverPromise).toEqual({ ok: false, code: 'oversize', reason: 'hook input exceeded 4 bytes' });

    // 1c. Raw non-Buffer Uint8Array subarray via objectMode stream.
    const objStream = new PassThrough({ objectMode: true });
    const objPromise = readBoundedStdin(16, 500, objStream);
    objStream.end(new Uint8Array([99, 65, 66, 99]).subarray(1, 3));
    const objRes = await objPromise;
    expect(objRes.ok).toBe(true);
    if (objRes.ok) expect(objRes.bytes.toString('utf8')).toBe('AB');

    // 2. Exact cap boundary passes; cap + 1 fails with oversize on EOF and on open stream.
    const exact = new PassThrough();
    const exactPromise = readBoundedStdin(4, 500, exact);
    exact.end('1234');
    const exactRes = await exactPromise;
    expect(exactRes.ok).toBe(true);
    if (exactRes.ok) expect(exactRes.bytes.toString('utf8')).toBe('1234');

    const overEof = new PassThrough();
    const overEofPromise = readBoundedStdin(4, 500, overEof);
    overEof.end('12345');
    expect(await overEofPromise).toEqual({ ok: false, code: 'oversize', reason: 'hook input exceeded 4 bytes' });

    const overOpen = new PassThrough();
    const overOpenPromise = readBoundedStdin(4, 40, overOpen);
    overOpen.write('12345');
    expect(await overOpenPromise).toEqual({ ok: false, code: 'oversize', reason: 'hook input exceeded 4 bytes' });
    overOpen.end();

    // 3. Open stream without EOF times out cleanly and removes all listeners.
    const open = new PassThrough();
    open.write('{"partial":');
    const t0 = performance.now();
    const openRes = await readBoundedStdin(64, 40, open);
    expect(openRes).toEqual({ ok: false, code: 'timeout', reason: 'timed out reading hook input' });
    // gstack-timing-ok: bounded stdin timeout duration is the contract under test
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(open.listenerCount('data')).toBe(0);
    expect(open.listenerCount('end')).toBe(0);
    expect(open.listenerCount('close')).toBe(0);
    expect(open.listenerCount('error')).toBe(0);
    open.end();

    // 4. Stream error and premature destroy without EOF fail safely.
    const errored = new PassThrough();
    const erroredPromise = readBoundedStdin(64, 500, errored);
    errored.destroy(new Error('pipe reset'));
    expect(await erroredPromise).toEqual({ ok: false, code: 'error', reason: 'could not read hook input' });

    const premature = new PassThrough();
    const prematurePromise = readBoundedStdin(64, 500, premature);
    premature.write('{"tool_name":"Bash"');
    premature.destroy();
    expect(await prematurePromise).toEqual({ ok: false, code: 'error', reason: 'could not read hook input' });

    // 5. Already-ended and already-destroyed streams settle immediately.
    const ended = new PassThrough();
    ended.resume();
    ended.end();
    await new Promise<void>((r) => ended.once('end', () => r()));
    const endedRes = await readBoundedStdin(64, 500, ended);
    expect(endedRes.ok).toBe(true);
    if (endedRes.ok) expect(endedRes.bytes.length).toBe(0);

    const destroyed = new PassThrough();
    destroyed.destroy();
    expect(await readBoundedStdin(64, 500, destroyed)).toEqual({
      ok: false,
      code: 'error',
      reason: 'could not read hook input',
    });

    const preErrored = new PassThrough();
    preErrored.on('error', () => {});
    preErrored.destroy(new Error('pre-existing'));
    expect(await readBoundedStdin(64, 500, preErrored)).toEqual({
      ok: false,
      code: 'error',
      reason: 'could not read hook input',
    });

    // 5b. Continuous synchronous Readable settles immediately on oversize and checks deadline before limit.
    let overReads = 0;
    const flood = new Readable({
      read() {
        overReads++;
        if (overReads > 20) { this.push(null); return; }
        this.push(Buffer.alloc(65536, 0x78));
      },
    });
    try {
      expect(await readBoundedStdin(1024, 200, flood)).toEqual({
        ok: false,
        code: 'oversize',
        reason: 'hook input exceeded 1024 bytes',
      });
      expect(overReads).toBeLessThanOrEqual(3);
      expect(flood.listenerCount('data')).toBe(0);
    } finally {
      flood.destroy();
    }

    let trickleReads = 0;
    const trickle = new Readable({
      read() {
        trickleReads++;
        if (trickleReads > 2_000_000) { this.push(null); return; }
        this.push(Buffer.from('a'));
      },
    });
    try {
      const trickleRes = await readBoundedStdin(100_000_000, 40, trickle);
      expect(trickleRes).toEqual({ ok: false, code: 'timeout', reason: 'timed out reading hook input' });
      expect(trickle.listenerCount('data')).toBe(0);
    } finally {
      trickle.destroy();
    }

    // 5c. Synchronously settling inside stream.on('data') must not call resume() after pause().
    let paused = false;
    let resumedAfterSettle = false;
    const syncEmitter = Object.assign(new EventEmitter(), {
      pause() { paused = true; return this; },
      resume() { if (paused) resumedAfterSettle = true; return this; },
    });
    const origOn = syncEmitter.on.bind(syncEmitter);
    syncEmitter.on = (event: string | symbol, fn: (...args: unknown[]) => void) => {
      origOn(event, fn);
      if (event === 'data') syncEmitter.emit('data', Buffer.from('12345'));
      return syncEmitter;
    };
    expect(await readBoundedStdin(4, 200, syncEmitter as unknown as NodeJS.ReadableStream)).toEqual({
      ok: false,
      code: 'oversize',
      reason: 'hook input exceeded 4 bytes',
    });
    expect(paused).toBe(true);
    expect(resumedAfterSettle).toBe(false);

    // 6. Deadline budget helper clamps to STDIN_TIMEOUT_MS and leaves post-stdin reserve.
    expect(stdinReadBudgetMs(10_000, 800)).toBe(STDIN_TIMEOUT_MS);
    expect(stdinReadBudgetMs(10_000, 7_000)).toBe(500);
    expect(stdinReadBudgetMs(10_000, 9_900)).toBe(100);
  });

  test('open stdin pipe without EOF times out promptly and fails to ask on both Claude Code and Codex', async () => {
    const startupAllowanceMs = process.platform === 'win32' ? 4_500 : 3_000;
    const maxElapsedMs = STDIN_TIMEOUT_MS + startupAllowanceMs;

    async function runHoldingStdin(
      shimPath: string,
      extraEnv: Record<string, string>,
      writeText?: string,
    ): Promise<{ code: number | null; ms: number; stdout: string; stderr: string }> {
      const t0 = performance.now();
      const child = Bun.spawn(['bash', shimPath], {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
        env: { PATH: process.env.PATH ?? '', HOME: state, GSTACK_STATE_ROOT: state, ...extraEnv },
      });
      let killed = false;
      const killTimer = setTimeout(() => {
        killed = true;
        child.kill('SIGKILL');
      }, maxElapsedMs + 2_000);
      try {
        if (writeText !== undefined) {
          child.stdin.write(writeText);
          child.stdin.flush();
        }
        const code = await child.exited;
        const [stdout, stderr] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        expect(killed, `hook hung past deadline: ${shimPath}`).toBe(false);
        return { code, ms: performance.now() - t0, stdout: stdout.trim(), stderr };
      } finally {
        clearTimeout(killTimer);
        try { child.stdin.end(); } catch { /* already closed */ }
        try { child.kill(); } catch { /* already exited */ }
      }
    }

    // Off switch returns silently immediately without waiting for stdin timeout (run uncontended first).
    const [claudeOff, codexOff] = await Promise.all([
      runHoldingStdin(SHIM, { GSTACK_DESTRUCTIVE_GUARD: 'off' }),
      runHoldingStdin(CODEX_SHIM, { GSTACK_DESTRUCTIVE_GUARD: 'off' }),
    ]);
    const offBudgetMs = process.platform === 'win32' ? STDIN_TIMEOUT_MS + 2_000 : STDIN_TIMEOUT_MS;
    expect(claudeOff.code).toBe(0);
    expect(claudeOff.stdout).toBe('');
    // gstack-timing-ok: off switch must exit before waiting out the stdin timeout
    expect(claudeOff.ms).toBeLessThan(offBudgetMs);
    expect(codexOff.code).toBe(0);
    expect(codexOff.stdout).toBe('');
    // gstack-timing-ok: off switch must exit before waiting out the stdin timeout
    expect(codexOff.ms).toBeLessThan(offBudgetMs);

    const [
      claudeInteractive,
      claudeHeadless,
      codexInteractive,
      codexHeadless,
      claudePartial,
      codexPartial,
      claudeOverOpen,
      codexOverOpen,
    ] = await Promise.all([
      runHoldingStdin(SHIM, { CLAUDE_CODE_ENTRYPOINT: 'cli' }),
      runHoldingStdin(SHIM, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }),
      runHoldingStdin(CODEX_SHIM, {}),
      runHoldingStdin(CODEX_SHIM, { CI: '1' }),
      runHoldingStdin(SHIM, { CLAUDE_CODE_ENTRYPOINT: 'cli' }, '{"tool_name":"Bash","tool_input":{"command":"git status"'),
      runHoldingStdin(CODEX_SHIM, {}, '{"tool_name":"Bash","tool_input":{"command":"git status"'),
      runHoldingStdin(SHIM, { CLAUDE_CODE_ENTRYPOINT: 'cli' }, 'x'.repeat(MAX_STDIN_BYTES + 128)),
      runHoldingStdin(CODEX_SHIM, {}, 'x'.repeat(MAX_STDIN_BYTES + 128)),
    ]);

    for (const r of [claudeInteractive, claudeHeadless, codexInteractive, codexHeadless, claudePartial, codexPartial, claudeOverOpen, codexOverOpen]) {
      expect(r.code).toBe(0);
      // gstack-timing-ok: open stdin pipe must fail-to-ask inside the hook deadline
      expect(r.ms).toBeLessThan(maxElapsedMs);
    }

    expect(decision(claudeInteractive.stdout).permissionDecision).toBe('ask');
    expect(decision(claudeInteractive.stdout).permissionDecisionReason).toContain('timed out reading hook input');
    expect(decision(claudeInteractive.stdout).permissionDecisionReason).toContain(ASK_NOTE);

    expectUnattendedDeny(claudeHeadless.stdout, 'headless', 'timed out reading hook input');

    expect(decision(codexInteractive.stdout).permissionDecision).toBe('deny');
    expect(decision(codexInteractive.stdout).permissionDecisionReason).toContain('timed out reading hook input');
    expect(decision(codexInteractive.stdout).permissionDecisionReason).toContain('stop and ask the user');

    expectUnattendedDeny(codexHeadless.stdout, 'headless', 'timed out reading hook input');

    expect(decision(claudePartial.stdout).permissionDecision).toBe('ask');
    expect(decision(claudePartial.stdout).permissionDecisionReason).toContain('timed out reading hook input');
    expect(decision(codexPartial.stdout).permissionDecision).toBe('deny');
    expect(decision(codexPartial.stdout).permissionDecisionReason).toContain('timed out reading hook input');

    // Oversized open pipes report size-cap reason rather than hanging on both Claude Code and Codex.
    expect(decision(claudeOverOpen.stdout).permissionDecision).toBe('ask');
    expect(decision(claudeOverOpen.stdout).permissionDecisionReason).toContain(`hook input exceeded ${MAX_STDIN_BYTES} bytes`);
    expect(decision(codexOverOpen.stdout).permissionDecision).toBe('deny');
    expect(decision(codexOverOpen.stdout).permissionDecisionReason).toContain(`hook input exceeded ${MAX_STDIN_BYTES} bytes`);

    // On Linux, codex exec ancestor fails closed (deny) after a stdin timeout.
    if (process.platform === 'linux') {
      const execDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-codex-exec-stdin-'));
      try {
        const fakeCodex = path.join(execDir, 'codex');
        fs.writeFileSync(fakeCodex, `#!/usr/bin/env bash\nbash "$2"\n`, { mode: 0o755 });
        const cleanEnv: Record<string, string | undefined> = { ...process.env, HOME: state, GSTACK_STATE_ROOT: state };
        for (const k of ['CI', 'GITHUB_ACTIONS', 'CLAUDE_CODE_ENTRYPOINT', 'CONDUCTOR_WORKSPACE_PATH', 'CONDUCTOR_PORT', 'GSTACK_HEADLESS', 'GSTACK_SESSION_KIND', 'GSTACK_DESTRUCTIVE_GUARD', 'OPENCLAW_SESSION', 'CODEX_THREAD_ID']) {
          delete cleanEnv[k];
        }
        const t0 = performance.now();
        const child = Bun.spawn([fakeCodex, 'exec', CODEX_SHIM], {
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
          env: cleanEnv,
        });
        const killer = setTimeout(() => child.kill('SIGKILL'), maxElapsedMs + 2_000);
        try {
          const code = await child.exited;
          const out = (await new Response(child.stdout).text()).trim();
          expect(code).toBe(0);
          // gstack-timing-ok: open stdin pipe under codex exec must exit inside the hook deadline
          expect(performance.now() - t0).toBeLessThan(maxElapsedMs);
          expectUnattendedDeny(out, 'headless', 'timed out reading hook input');
        } finally {
          clearTimeout(killer);
          try { child.stdin.end(); } catch { /* already closed */ }
          try { child.kill(); } catch { /* already exited */ }
        }
      } finally {
        fs.rmSync(execDir, { recursive: true, force: true });
      }
    }
  }, 20_000);

  test('oversized (>2 MiB) closed stdin asks interactively, fails closed unattended/headlessly without EPIPE crash, and stays silent when off', () => {
    const oversized = 'x'.repeat(MAX_STDIN_BYTES + 128);
    const expected = `hook input exceeded ${MAX_STDIN_BYTES} bytes`;

    const claude = run(SHIM, oversized, { CLAUDE_CODE_ENTRYPOINT: 'cli' });
    expect(claude.code).toBe(0);
    expect(decision(claude.stdout).permissionDecision).toBe('ask');
    expect(decision(claude.stdout).permissionDecisionReason).toContain(expected);
    expect(decision(claude.stdout).permissionDecisionReason).toContain(ASK_NOTE);

    const claudeHeadless = run(SHIM, oversized, { GSTACK_HEADLESS: '1' });
    expect(claudeHeadless.code).toBe(0);
    expectUnattendedDeny(claudeHeadless.stdout, 'headless', expected);

    const claudeUnattended = run(SHIM, oversized, { GSTACK_SESSION_KIND: 'unattended' });
    expect(claudeUnattended.code).toBe(0);
    expectUnattendedDeny(claudeUnattended.stdout, 'unattended', expected);

    const codex = run(CODEX_SHIM, oversized);
    expect(codex.code).toBe(0);
    expect(decision(codex.stdout).permissionDecision).toBe('deny');
    expect(decision(codex.stdout).permissionDecisionReason).toContain(expected);
    expect(decision(codex.stdout).permissionDecisionReason).toContain('stop and ask the user');

    const codexHeadless = run(CODEX_SHIM, oversized, { CI: '1' });
    expect(codexHeadless.code).toBe(0);
    expectUnattendedDeny(codexHeadless.stdout, 'headless', expected);

    const codexUnattended = run(CODEX_SHIM, oversized, { GSTACK_SESSION_KIND: 'unattended' });
    expect(codexUnattended.code).toBe(0);
    expectUnattendedDeny(codexUnattended.stdout, 'unattended', expected);

    expect(run(SHIM, oversized, { GSTACK_DESTRUCTIVE_GUARD: 'off' }).stdout).toBe('');
    expect(run(CODEX_SHIM, oversized, { GSTACK_DESTRUCTIVE_GUARD: 'off' }).stdout).toBe('');

    // Continuous device input (/dev/zero) settles immediately on oversize without starving timers.
    if (process.platform !== 'win32' && fs.existsSync('/dev/zero')) {
      for (const [shimPath, wantDecision] of [[SHIM, 'ask'], [CODEX_SHIM, 'deny']] as const) {
        const t0 = performance.now();
        const r = spawnSync('bash', ['-c', 'bash "$1" </dev/zero', '_', shimPath], {
          env: { PATH: process.env.PATH ?? '', HOME: state, GSTACK_STATE_ROOT: state, CLAUDE_CODE_ENTRYPOINT: 'cli' },
          encoding: 'utf8',
          timeout: 5_000,
        });
        expect(r.error).toBeUndefined();
        expect(r.status).toBe(0);
        // gstack-timing-ok: continuous /dev/zero stream must settle promptly instead of starving setTimeout
        expect(performance.now() - t0).toBeLessThan(3_000);
        expect(decision((r.stdout ?? '').trim()).permissionDecision).toBe(wantDecision);
        expect(decision((r.stdout ?? '').trim()).permissionDecisionReason).toContain(expected);
      }
    }
  });

  test('missing, empty, corrupt, or unreadable hook/classifier files fail closed in unattended sessions and ask interactively on Claude Code and Codex', () => {
    const destructive = payload('rm -rf /var/data');
    const catastrophic = payload('rm -rf /');
    const nonPrefilteredBenign = payload('npm test');
    const makeCopy = () => {
      const fx = makeStubbedCheckout(fs.readFileSync(CHECK, 'utf8'));
      fs.copyFileSync(path.join(ROOT, 'careful', 'bin', 'hook-extract.sh'), path.join(fx.tmp, 'careful', 'bin', 'hook-extract.sh'));
      fs.copyFileSync(path.join(ROOT, 'careful', 'bin', 'mask-commit-message.awk'), path.join(fx.tmp, 'careful', 'bin', 'mask-commit-message.awk'));
      fs.copyFileSync(path.join(ROOT, 'careful', 'bin', 'mask-search-pattern.awk'), path.join(fx.tmp, 'careful', 'bin', 'mask-search-pattern.awk'));
      fs.copyFileSync(path.join(ROOT, 'careful', 'bin', 'shell-words.awk'), path.join(fx.tmp, 'careful', 'bin', 'shell-words.awk'));
      return fx;
    };

    const scenarios: Array<{
      name: string;
      corrupt: (tmp: string) => void;
      restore?: (tmp: string) => void;
      detail: string;
      skipOnWinOrRoot?: boolean;
    }> = [
      {
        name: 'missing TS hook scripts',
        corrupt: (tmp) => {
          fs.unlinkSync(path.join(tmp, 'hosts', 'claude', 'hooks', 'destructive-guard-hook.ts'));
          fs.unlinkSync(path.join(tmp, 'hosts', 'codex', 'hooks', 'codex-destructive-guard-hook.ts'));
        },
        detail: 'failed to start',
      },
      {
        name: 'empty 0-byte TS hook scripts',
        corrupt: (tmp) => {
          fs.writeFileSync(path.join(tmp, 'hosts', 'claude', 'hooks', 'destructive-guard-hook.ts'), '');
          fs.writeFileSync(path.join(tmp, 'hosts', 'codex', 'hooks', 'codex-destructive-guard-hook.ts'), '');
        },
        detail: 'failed to start',
      },
      {
        name: 'syntax-broken TS hook scripts',
        corrupt: (tmp) => {
          fs.writeFileSync(path.join(tmp, 'hosts', 'claude', 'hooks', 'destructive-guard-hook.ts'), 'export const broken = (((');
          fs.writeFileSync(path.join(tmp, 'hosts', 'codex', 'hooks', 'codex-destructive-guard-hook.ts'), 'export const broken = (((');
        },
        detail: 'failed to start',
      },
      {
        name: 'comment-only silent-exit-0 TS hook scripts',
        corrupt: (tmp) => {
          fs.writeFileSync(path.join(tmp, 'hosts', 'claude', 'hooks', 'destructive-guard-hook.ts'), '// truncated no-op\n');
          fs.writeFileSync(path.join(tmp, 'hosts', 'codex', 'hooks', 'codex-destructive-guard-hook.ts'), '// truncated no-op\n');
        },
        detail: 'failed to start',
      },
      {
        name: 'unreadable TS hook scripts',
        corrupt: (tmp) => {
          fs.chmodSync(path.join(tmp, 'hosts', 'claude', 'hooks', 'destructive-guard-hook.ts'), 0o000);
          fs.chmodSync(path.join(tmp, 'hosts', 'codex', 'hooks', 'codex-destructive-guard-hook.ts'), 0o000);
        },
        restore: (tmp) => {
          fs.chmodSync(path.join(tmp, 'hosts', 'claude', 'hooks', 'destructive-guard-hook.ts'), 0o644);
          fs.chmodSync(path.join(tmp, 'hosts', 'codex', 'hooks', 'codex-destructive-guard-hook.ts'), 0o644);
        },
        detail: 'failed to start',
        skipOnWinOrRoot: true,
      },
      {
        name: 'missing check-careful.sh classifier',
        corrupt: (tmp) => {
          fs.unlinkSync(path.join(tmp, 'careful', 'bin', 'check-careful.sh'));
        },
        detail: 'classifier could not start',
      },
      {
        name: 'unreadable check-careful.sh classifier',
        corrupt: (tmp) => {
          fs.chmodSync(path.join(tmp, 'careful', 'bin', 'check-careful.sh'), 0o000);
        },
        restore: (tmp) => {
          fs.chmodSync(path.join(tmp, 'careful', 'bin', 'check-careful.sh'), 0o755);
        },
        detail: 'classifier could not start',
        skipOnWinOrRoot: true,
      },
      {
        name: 'missing hook-extract.sh helper',
        corrupt: (tmp) => {
          fs.unlinkSync(path.join(tmp, 'careful', 'bin', 'hook-extract.sh'));
        },
        detail: 'Hook helpers unavailable',
      },
      {
        name: 'unreadable hook-extract.sh helper',
        corrupt: (tmp) => {
          fs.chmodSync(path.join(tmp, 'careful', 'bin', 'hook-extract.sh'), 0o000);
        },
        restore: (tmp) => {
          fs.chmodSync(path.join(tmp, 'careful', 'bin', 'hook-extract.sh'), 0o644);
        },
        detail: 'Hook helpers unavailable',
        skipOnWinOrRoot: true,
      },
      {
        name: 'classifier internal error caught by check-careful EXIT trap',
        corrupt: (tmp) => {
          fs.writeFileSync(
            path.join(tmp, 'careful', 'bin', 'check-careful.sh'),
            '#!/usr/bin/env bash\nprintf \'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"[careful] The destructive-command check failed on this command (exit 127), so it could not be checked. Approve only if you know what it does."}}\\n\'\n',
            { mode: 0o755 },
          );
        },
        detail: 'The destructive-command check failed on this command',
      },
      {
        name: 'classifier disk-redirect probe cap overflow',
        corrupt: (tmp) => {
          fs.writeFileSync(
            path.join(tmp, 'careful', 'bin', 'check-careful.sh'),
            '#!/usr/bin/env bash\nprintf \'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"[careful] This command writes to more than 64 folders under disk-like names, more than the destructive-command check looks up, so it could not be fully checked. Approve only if you know what it does."}}\\n\'\n',
            { mode: 0o755 },
          );
        },
        detail: 'more than 64 folders under disk-like names',
      },
    ];

    const nonRootPosix = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;
    for (const sc of scenarios) {
      if (sc.skipOnWinOrRoot && !nonRootPosix) continue;
      const fx = makeCopy();
      try {
        sc.corrupt(fx.tmp);

        // Unattended + runtime unavailable -> FAIL CLOSED (deny) on both Claude Code and Codex.
        for (const cmdPayload of [catastrophic, destructive, nonPrefilteredBenign]) {
          const claudeUnattended = run(fx.claudeShim, cmdPayload, { GSTACK_SESSION_KIND: 'unattended' });
          expect({ scenario: sc.name, code: claudeUnattended.code }).toEqual({ scenario: sc.name, code: 0 });
          expectUnattendedDeny(claudeUnattended.stdout, 'unattended', sc.detail);

          const codexUnattended = run(fx.codexShim, cmdPayload, { GSTACK_SESSION_KIND: 'unattended' });
          expect({ scenario: sc.name, code: codexUnattended.code }).toEqual({ scenario: sc.name, code: 0 });
          expectUnattendedDeny(codexUnattended.stdout, 'unattended', sc.detail);
        }

        // Interactive + runtime unavailable -> interactive ask (Claude) / ask-deny (Codex) preserved.
        const claudeInteractive = run(fx.claudeShim, destructive, { CLAUDE_CODE_ENTRYPOINT: 'cli' });
        expect(claudeInteractive.code).toBe(0);
        expect(decision(claudeInteractive.stdout).permissionDecision).toBe('ask');
        expect(decision(claudeInteractive.stdout).permissionDecisionReason).toContain(ASK_NOTE);

        const codexInteractive = run(fx.codexShim, destructive);
        expect(codexInteractive.code).toBe(0);
        expect(decision(codexInteractive.stdout).permissionDecision).toBe('deny');
        expect(decision(codexInteractive.stdout).permissionDecisionReason).toContain('stop and ask the user');

        // Explicit opt-out (env and config) stays silent even when runtime is unavailable.
        expect(run(fx.claudeShim, destructive, { GSTACK_DESTRUCTIVE_GUARD: 'off', GSTACK_SESSION_KIND: 'unattended' })).toEqual({ code: 0, stdout: '', stderr: '' });
        expect(run(fx.codexShim, destructive, { GSTACK_DESTRUCTIVE_GUARD: 'off', GSTACK_SESSION_KIND: 'unattended' })).toEqual({ code: 0, stdout: '', stderr: '' });
        fs.writeFileSync(path.join(state, 'config.yaml'), 'destructive_guard: off\n');
        expect(run(fx.claudeShim, destructive, { GSTACK_SESSION_KIND: 'unattended' }).stdout).toBe('');
        expect(run(fx.codexShim, destructive, { GSTACK_SESSION_KIND: 'unattended' }).stdout).toBe('');
        // Env on overrides config off and still fails closed unattended.
        expectUnattendedDeny(
          run(fx.claudeShim, destructive, { GSTACK_DESTRUCTIVE_GUARD: 'on', GSTACK_SESSION_KIND: 'unattended' }).stdout,
          'unattended',
          sc.detail,
        );
        expectUnattendedDeny(
          run(fx.codexShim, destructive, { GSTACK_DESTRUCTIVE_GUARD: 'on', GSTACK_SESSION_KIND: 'unattended' }).stdout,
          'unattended',
          sc.detail,
        );
        fs.writeFileSync(path.join(state, 'config.yaml'), 'destructive_guard: on\n');
      } finally {
        sc.restore?.(fx.tmp);
        fx.cleanup();
      }
    }
  }, 20_000);

  test('broken bun wrappers (silent exit 0, multi-line stdout, non-zero exit, non-executable) never let rm -rf / run unattended and ask interactively on Claude Code and Codex', () => {
    const input = payload('rm -rf /');
    const checked = run(CHECK, input).stdout;
    const brokenBuns: Array<[string, string, number]> = [
      ['silent exit 0', '#!/usr/bin/env bash\nexit 0\n', 0o755],
      ['multi-line stdout exit 0', `#!/usr/bin/env bash\nprintf '{}\\n{}\\n'\nexit 0\n`, 0o755],
      ['non-zero exit with partial stdout', `#!/usr/bin/env bash\nprintf '{}\\n'\nexit 2\n`, 0o755],
      ['non-zero exit with crash message', '#!/usr/bin/env bash\necho "bun crashed" >&2\nexit 134\n', 0o755],
      ['non-executable bun binary', '#!/usr/bin/env bash\nexit 0\n', 0o644],
    ];

    for (const [label, body, mode] of brokenBuns) {
      const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-badbun-'));
      try {
        fs.writeFileSync(path.join(fakeBin, 'bun'), body, { mode });
        const pathWithFake = `${fakeBin}:/usr/bin:/bin`;

        // Unattended -> deny on both Claude Code and Codex: a Bun that does not even start counts as no Bun, so
        // check-careful.sh answers; one that starts and then fails blocks.
        const starts = label.includes('exit 0');
        const expectDeny = (stdout: string) => starts ? expectUnattendedDeny(stdout, 'unattended', 'failed to start') : expect(stdout).toBe(checked);
        const claudeUnattended = run(SHIM, input, { PATH: pathWithFake, GSTACK_SESSION_KIND: 'unattended' });
        expect({ label, code: claudeUnattended.code }).toEqual({ label, code: 0 });
        expectDeny(claudeUnattended.stdout);

        const codexUnattended = run(CODEX_SHIM, input, { PATH: pathWithFake, GSTACK_SESSION_KIND: 'unattended' });
        expect({ label, code: codexUnattended.code }).toEqual({ label, code: 0 });
        expectDeny(codexUnattended.stdout);

        // Interactive -> ask (Claude) / ask-deny (Codex) preserved.
        const claudeInteractive = run(SHIM, input, { PATH: pathWithFake, CLAUDE_CODE_ENTRYPOINT: 'cli' });
        expect({ label, code: claudeInteractive.code, dec: decision(claudeInteractive.stdout).permissionDecision }).toEqual({ label, code: 0, dec: 'ask' });

        const codexInteractive = run(CODEX_SHIM, input, { PATH: pathWithFake });
        expect({ label, code: codexInteractive.code, dec: decision(codexInteractive.stdout).permissionDecision }).toEqual({ label, code: 0, dec: 'deny' });
        expect(decision(codexInteractive.stdout).permissionDecisionReason).toContain('stop and ask the user');

        // Explicit opt-out stays silent even with broken bun wrapper.
        expect(run(SHIM, input, { PATH: pathWithFake, GSTACK_DESTRUCTIVE_GUARD: 'off', GSTACK_SESSION_KIND: 'unattended' }).stdout).toBe('');
        expect(run(CODEX_SHIM, input, { PATH: pathWithFake, GSTACK_DESTRUCTIVE_GUARD: 'off', GSTACK_SESSION_KIND: 'unattended' }).stdout).toBe('');
      } finally {
        fs.rmSync(fakeBin, { recursive: true, force: true });
      }
    }
  });

  test('every unattended/headless/spawned marker fails closed on runtime unavailable while healthy non-destructive commands stay allowed on both hosts', () => {
    const fx = makeStubbedCheckout('#!/usr/bin/env bash\nexit 1\n');
    const bashBin = Bun.which('bash') ?? (process.platform === 'win32' ? 'bash' : '/bin/bash');
    const runNoBun = (file: string, input: string, extra: Record<string, string>) => {
      const r = spawnSync(bashBin, [file], {
        input,
        env: { PATH: '/nonexistent', HOME: state, GSTACK_STATE_ROOT: state, ...extra },
        encoding: 'utf8',
        timeout: 15_000,
      });
      return { code: r.status, stdout: (r.stdout ?? '').trim() };
    };
    try {
      const destructive = payload('rm -rf /var/data');
      const claudeKinds: Array<[Record<string, string>, string]> = [
        [{ GSTACK_SESSION_KIND: 'unattended' }, 'unattended'],
        [{ GSTACK_SESSION_KIND: 'unattended', CLAUDE_CODE_ENTRYPOINT: 'cli' }, 'unattended'],
        [{ GSTACK_SESSION_KIND: 'unattended', CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }, 'unattended'],
        [{ GSTACK_SESSION_KIND: 'unattended', CLAUDE_CODE_ENTRYPOINT: 'sdk-ts', CONDUCTOR_WORKSPACE_PATH: '/tmp/ws' }, 'unattended'],
        [{ GSTACK_SESSION_KIND: 'spawned' }, 'spawned'],
        [{ OPENCLAW_SESSION: '1' }, 'spawned'],
        [{ GSTACK_HEADLESS: '1' }, 'headless'],
        [{ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }, 'headless'],
        [{ CLAUDE_CODE_ENTRYPOINT: 'sdk-py' }, 'headless'],
        [{ CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' }, 'headless'],
        [{ CI: '1' }, 'headless'],
        [{ GITHUB_ACTIONS: 'true' }, 'headless'],
      ];
      for (const [env, expectedKind] of claudeKinds) {
        const tsErr = run(fx.claudeShim, destructive, env);
        expect(tsErr.code).toBe(0);
        expectUnattendedDeny(tsErr.stdout, expectedKind, 'classifier exited with error');

        const noBunErr = runNoBun(SHIM, destructive, env);
        expect(noBunErr.code).toBe(0);
        expectUnattendedDeny(noBunErr.stdout, expectedKind, 'failed to start');

        // Healthy guard runtime still allows normal non-destructive commands (both prefiltered and non-prefiltered).
        const safeFast = run(SHIM, payload('git status'), env);
        expect(safeFast.code).toBe(0);
        expect(JSON.parse(safeFast.stdout)).toEqual({});
        const safeChecked = run(SHIM, payload('npm test'), env);
        expect(safeChecked.code).toBe(0);
        expect(JSON.parse(safeChecked.stdout)).toEqual({});
      }

      const codexKinds: Array<[Record<string, string>, string]> = [
        [{ GSTACK_SESSION_KIND: 'unattended' }, 'unattended'],
        [{ GSTACK_SESSION_KIND: 'spawned' }, 'spawned'],
        [{ OPENCLAW_SESSION: '1' }, 'spawned'],
        [{ GSTACK_HEADLESS: '1' }, 'headless'],
        [{ CI: '1' }, 'headless'],
        [{ GITHUB_ACTIONS: 'true' }, 'headless'],
      ];
      for (const [env, expectedKind] of codexKinds) {
        const tsErr = run(fx.codexShim, destructive, env);
        expect(tsErr.code).toBe(0);
        expectUnattendedDeny(tsErr.stdout, expectedKind, 'classifier exited with error');

        const noBunErr = runNoBun(CODEX_SHIM, destructive, env);
        expect(noBunErr.code).toBe(0);
        expectUnattendedDeny(noBunErr.stdout, expectedKind, 'failed to start');

        // Healthy guard runtime still allows normal non-destructive commands (empty stdout on Codex).
        const safeFast = run(CODEX_SHIM, payload('git status'), env);
        expect(safeFast.code).toBe(0);
        expect(safeFast.stdout).toBe('');
        const safeChecked = run(CODEX_SHIM, payload('npm test'), env);
        expect(safeChecked.code).toBe(0);
        expect(safeChecked.stdout).toBe('');
      }
    } finally {
      fx.cleanup();
    }
  }, 20_000);

  test('classifier timeout fails closed in unattended sessions on both Claude Code and Codex', async () => {
    const slowFx = makeStubbedCheckout('#!/usr/bin/env bash\nsleep 12\n');
    try {
      const destructive = payload('rm -rf /var/data');
      const runSlow = async (label: string, shimPath: string) => {
        const t0 = Date.now();
        const child = Bun.spawn(['bash', shimPath], {
          stdin: new TextEncoder().encode(destructive),
          stdout: 'pipe',
          stderr: 'pipe',
          env: { PATH: process.env.PATH ?? '', HOME: state, GSTACK_STATE_ROOT: state, GSTACK_SESSION_KIND: 'unattended' },
        });
        let killed = false;
        const killer = setTimeout(() => { killed = true; child.kill('SIGKILL'); }, 9_500);
        try {
          const code = await child.exited;
          const stdout = (await new Response(child.stdout).text()).trim();
          return { label, killed, code, ms: Date.now() - t0, stdout };
        } finally {
          clearTimeout(killer);
        }
      };
      const results = await Promise.all([
        runSlow('claude', slowFx.claudeShim),
        runSlow('codex', slowFx.codexShim),
      ]);
      for (const r of results) {
        expect({ label: r.label, killed: r.killed, code: r.code }).toEqual({ label: r.label, killed: false, code: 0 });
        // gstack-timing-ok: classifier timeout must fail closed inside the 10s hook budget
        expect(r.ms).toBeLessThan(9_500);
        expectUnattendedDeny(r.stdout, 'unattended', 'timed out');
      }
    } finally {
      slowFx.cleanup();
    }
  }, 20_000);

  test('single-line non-JSON, truncated JSON, and unrecognized JSON exit-0 stdout from a broken bun shim fail closed on Claude Code and Codex', () => {
    const input = payload('rm -rf /');
    const badOutputs = [
      ['plain warning', 'bun shim warning: runtime unavailable'],
      ['truncated JSON', '{"hookSpecificOutput":{"permissionDec'],
      ['unrecognized JSON', '{"foo":"bar"}'],
      ['whitespace only', '   '],
    ] as const;

    for (const [label, line] of badOutputs) {
      const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-badout-bun-'));
      try {
        const fakeBun = path.join(fakeBin, 'bun');
        const sq = line.replace(/'/g, "'\\''");
        fs.writeFileSync(fakeBun, `#!/usr/bin/env bash\nprintf '%s\\n' '${sq}'\nexit 0\n`, { mode: 0o755 });
        const fakePath = fakeBin + path.delimiter + (process.env.PATH ?? '');

        for (const [kind, modeEnv] of [
          ['unattended', { GSTACK_SESSION_KIND: 'unattended' }],
          ['headless', { GSTACK_HEADLESS: '1' }],
          ['spawned', { GSTACK_SESSION_KIND: 'spawned' }],
        ] as const) {
          const claudeUnatt = run(SHIM, input, { PATH: fakePath, ...modeEnv });
          expect(claudeUnatt.code, `${label} ${kind}`).toBe(0);
          expectUnattendedDeny(claudeUnatt.stdout, kind, 'failed to start');

          const codexUnatt = run(CODEX_SHIM, input, { PATH: fakePath, ...modeEnv });
          expect(codexUnatt.code, `${label} ${kind}`).toBe(0);
          expectUnattendedDeny(codexUnatt.stdout, kind, 'failed to start');
        }

        const claudeInter = run(SHIM, input, { PATH: fakePath, GSTACK_SESSION_KIND: 'interactive' });
        expect(claudeInter.code, label).toBe(0);
        expect(JSON.parse(claudeInter.stdout).hookSpecificOutput.permissionDecision).toBe('ask');

        const codexInter = run(CODEX_SHIM, input, { PATH: fakePath, GSTACK_SESSION_KIND: 'interactive' });
        expect(codexInter.code, label).toBe(0);
        expect(JSON.parse(codexInter.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
        expect(JSON.parse(codexInter.stdout).hookSpecificOutput.permissionDecisionReason).toContain('Codex hooks cannot ask');

        expect(run(SHIM, input, { PATH: fakePath, GSTACK_SESSION_KIND: 'unattended', GSTACK_DESTRUCTIVE_GUARD: 'off' }).stdout, label).toBe('');
        expect(run(CODEX_SHIM, input, { PATH: fakePath, GSTACK_SESSION_KIND: 'unattended', GSTACK_DESTRUCTIVE_GUARD: 'off' }).stdout, label).toBe('');
      } finally {
        fs.rmSync(fakeBin, { recursive: true, force: true });
      }
    }
  });

  test.skipIf(process.platform === 'win32')('direct TS hook invocation fails closed unattended when no JSON parser or tr is on PATH', () => {
    const claudeTs = path.join(ROOT, 'hosts', 'claude', 'hooks', 'destructive-guard-hook.ts');
    const codexTs = path.join(ROOT, 'hosts', 'codex', 'hooks', 'codex-destructive-guard-hook.ts');
    const input = payload('rm -rf /');

    for (const includeTr of [true, false]) {
      const minBin = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-minpath-'));
      try {
        const tools = includeTr ? ['bash', 'sh', 'cat', 'tr', 'grep', 'sed', 'awk', 'head'] : ['bash', 'sh', 'cat', 'grep', 'sed', 'awk', 'head'];
        for (const tool of tools) {
          const found = Bun.which(tool);
          if (found) fs.symlinkSync(found, path.join(minBin, tool));
        }
        const env: NodeJS.ProcessEnv = {
          HOME: state,
          GSTACK_STATE_ROOT: state,
          PATH: minBin,
          GSTACK_SESSION_KIND: 'unattended',
        };
        for (const [label, script] of [['claude', claudeTs], ['codex', codexTs]] as const) {
          const r = spawnSync(process.execPath, ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', script], {
            input,
            encoding: 'utf8',
            env,
            timeout: 15_000,
          });
          expect(r.status, `${label} includeTr=${includeTr} stderr=${r.stderr}`).toBe(0);
          expectUnattendedDeny(r.stdout.trim(), 'unattended');
        }
      } finally {
        fs.rmSync(minBin, { recursive: true, force: true });
      }
    }
  });

  test('isUnverifiedClassifierAsk stays pinned to check-careful.sh unverified asks (bracketed, bracket-stripped, and blank)', () => {
    const checkSrc = fs.readFileSync(CHECK, 'utf8');
    const expectedPhrases = [
      'Hook helpers unavailable',
      'Could not parse the tool payload',
      'The destructive-command check failed on this command',
      'This command writes to more than 64 folders under disk-like names',
    ];
    for (const phrase of expectedPhrases) {
      expect(checkSrc).toContain(`[careful] ${phrase}`);
      expect(isUnverifiedClassifierAsk({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: `[careful] ${phrase}.` } })).toBe(true);
      expect(isUnverifiedClassifierAsk({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: `careful ${phrase}.` } })).toBe(true);
    }
    expect(isUnverifiedClassifierAsk({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: '' } })).toBe(true);
    expect(isUnverifiedClassifierAsk({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: '   ' } })).toBe(true);
    expect(isUnverifiedClassifierAsk({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } })).toBe(true);
    expect(isUnverifiedClassifierAsk({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: '[careful] Recursive delete of non-temp directory.' } })).toBe(false);
    expect(isUnverifiedClassifierAsk({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: '' } })).toBe(false);
  });
});
