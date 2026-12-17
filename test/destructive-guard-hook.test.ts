/**
 * hosts/claude/hooks/destructive-guard-hook (GST-3110): /careful's destructive-command check as an every-session
 * PreToolUse hook. Its decisions are check-careful.sh's own; an ask names the hook and its off switch, a deny does
 * not; the destructive_guard switch (env, then config, then SWITCH_DEFAULT) turns it off.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SWITCH_DEFAULT } from '../lib/skill-route';
import {
  ASK_NOTE,
  failToAskDecision,
  fallbackSessionKindFromEnv,
  formatClaudeDecision,
} from '../hosts/claude/hooks/destructive-guard-hook.ts';

const ROOT = path.resolve(import.meta.dir, '..');
const SHIM = path.join(ROOT, 'hosts', 'claude', 'hooks', 'destructive-guard-hook');
const CHECK = path.join(ROOT, 'careful', 'bin', 'check-careful.sh');

let state = '';
beforeEach(() => { state = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-dguard-')); });
afterEach(() => fs.rmSync(state, { recursive: true, force: true }));

const payload = (command: string, tool = 'Bash') => JSON.stringify({ session_id: 's', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command } });
const run = (file: string, input: string, env: Record<string, string> = {}) => {
  const r = spawnSync('bash', [file], { input, env: { PATH: process.env.PATH ?? '', HOME: state, GSTACK_STATE_ROOT: state, ...env }, encoding: 'utf8', timeout: 30_000 });
  return { code: r.status, stdout: (r.stdout ?? '').trim(), stderr: r.stderr ?? '' };
};
const decision = (stdout: string) => JSON.parse(stdout).hookSpecificOutput ?? {};

describe('destructive-guard hook', () => {
  test('on by default: an ask keeps check-careful.sh\'s reason and adds the hook and its off switch', () => {
    expect(SWITCH_DEFAULT.destructive_guard).toBe('on');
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

describe('destructive-guard hook fail-to-ask on errors and malformed input', () => {
  const CODEX_SHIM = path.join(ROOT, 'hosts', 'codex', 'hooks', 'codex-destructive-guard-hook');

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

  test('malformed stdin JSON asks interactively and warns headlessly on both Claude Code and Codex', () => {
    for (const bad of ['{not valid json', '[{"broken":', 'plain text command']) {
      const claudeInteractive = run(SHIM, bad, { CLAUDE_CODE_ENTRYPOINT: 'cli' });
      expect(claudeInteractive.code).toBe(0);
      expect(decision(claudeInteractive.stdout).permissionDecision).toBe('ask');
      expect(decision(claudeInteractive.stdout).permissionDecisionReason).toContain(ASK_NOTE);

      const claudeHeadless = run(SHIM, bad, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
      expect(claudeHeadless.code).toBe(0);
      expect(JSON.parse(claudeHeadless.stdout).systemMessage).toContain('Allowed without asking: this headless session');

      const codexInteractive = run(CODEX_SHIM, bad);
      expect(codexInteractive.code).toBe(0);
      expect(decision(codexInteractive.stdout).permissionDecision).toBe('deny');
      expect(decision(codexInteractive.stdout).permissionDecisionReason).toContain('stop and ask the user');

      const codexHeadless = run(CODEX_SHIM, bad, { CI: '1' });
      expect(codexHeadless.code).toBe(0);
      expect(JSON.parse(codexHeadless.stdout).systemMessage).toContain('Allowed without asking: this headless session');
    }
  });

  test('classifier exit error, empty output, and malformed output fail to ask on Claude Code and Codex', () => {
    const cases: Array<[string, string, string]> = [
      ['non-zero exit', '#!/usr/bin/env bash\nexit 1\n', 'classifier exited with error'],
      ['empty output', '#!/usr/bin/env bash\nexit 0\n', 'classifier produced empty output'],
      ['malformed JSON', '#!/usr/bin/env bash\nprintf "not-json\\n"\nexit 0\n', 'classifier returned malformed output'],
      ['non-object JSON', '#!/usr/bin/env bash\nprintf "[1,2,3]\\n"\nexit 0\n', 'classifier returned invalid decision'],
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
        expect(JSON.parse(claudeHeadless.stdout).systemMessage).toContain(expectedDetail);

        const codex = run(fx.codexShim, input);
        expect({ label, code: codex.code, dec: decision(codex.stdout).permissionDecision }).toEqual({ label, code: 0, dec: 'deny' });
        expect(decision(codex.stdout).permissionDecisionReason).toContain(expectedDetail);
        expect(decision(codex.stdout).permissionDecisionReason).toContain('stop and ask the user');

        const codexHeadless = run(fx.codexShim, input, { CI: '1' });
        expect(codexHeadless.code).toBe(0);
        expect(JSON.parse(codexHeadless.stdout).systemMessage).toContain(expectedDetail);

        // Guard explicitly off stays silent even when the classifier is broken.
        expect(run(fx.claudeShim, input, { GSTACK_DESTRUCTIVE_GUARD: 'off' }).stdout).toBe('');
        expect(run(fx.codexShim, input, { GSTACK_DESTRUCTIVE_GUARD: 'off' }).stdout).toBe('');
      } finally {
        fx.cleanup();
      }
    }
  });

  test('missing bun binary in outer bash shims fails to ask interactively, warns headlessly, and honors off switch', () => {
    const emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-nobun-'));
    try {
      // Minimal PATH containing POSIX tools (dirname, grep, printf) but no bun.
      const sysPath = '/usr/bin:/bin';
      const hasBunInSys = fs.existsSync('/usr/bin/bun') || fs.existsSync('/bin/bun');
      const noBunPath = hasBunInSys ? emptyBin : sysPath;
      if (hasBunInSys) {
        for (const tool of ['bash', 'sh', 'dirname', 'grep', 'printf', 'tr', 'ps']) {
          for (const dir of ['/usr/bin', '/bin']) {
            const p = path.join(dir, tool);
            if (fs.existsSync(p)) { fs.symlinkSync(p, path.join(emptyBin, tool)); break; }
          }
        }
      }
      const input = payload('rm -rf /var/data');

      const claude = run(SHIM, input, { PATH: noBunPath, CLAUDE_CODE_ENTRYPOINT: 'cli' });
      expect(claude.code).toBe(0);
      expect(decision(claude.stdout).permissionDecision).toBe('ask');
      expect(decision(claude.stdout).permissionDecisionReason).toContain('failed to start');

      const claudeSdk = run(SHIM, input, { PATH: noBunPath, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
      expect(claudeSdk.code).toBe(0);
      expect(JSON.parse(claudeSdk.stdout).systemMessage).toContain('failed to start');

      const codex = run(CODEX_SHIM, input, { PATH: noBunPath });
      expect(codex.code).toBe(0);
      expect(decision(codex.stdout).permissionDecision).toBe('deny');
      expect(decision(codex.stdout).permissionDecisionReason).toContain('failed to start');
      expect(decision(codex.stdout).permissionDecisionReason).toContain('stop and ask the user');

      const codexCi = run(CODEX_SHIM, input, { PATH: noBunPath, CI: '1' });
      expect(codexCi.code).toBe(0);
      expect(JSON.parse(codexCi.stdout).systemMessage).toContain('failed to start');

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

      // Local codex exec ancestor without CODEX_THREAD_ID or CI still degrades to headless warning.
      if (process.platform === 'linux') {
        const fakeCodex = path.join(emptyBin, 'codex');
        fs.writeFileSync(fakeCodex, `#!/usr/bin/env bash\nbash ${JSON.stringify(CODEX_SHIM)}\n`, { mode: 0o755 });
        const env: Record<string, string | undefined> = { ...process.env, HOME: state, GSTACK_STATE_ROOT: state, PATH: noBunPath };
        for (const k of ['CI', 'GITHUB_ACTIONS', 'CLAUDE_CODE_ENTRYPOINT', 'CONDUCTOR_WORKSPACE_PATH', 'CONDUCTOR_PORT', 'GSTACK_HEADLESS', 'GSTACK_SESSION_KIND', 'GSTACK_DESTRUCTIVE_GUARD', 'OPENCLAW_SESSION', 'CODEX_THREAD_ID']) {
          delete env[k];
        }
        const execRun = spawnSync(fakeCodex, ['exec', 'do something'], { input, encoding: 'utf8', env, timeout: 10000 });
        expect(execRun.status).toBe(0);
        const parsed = JSON.parse(execRun.stdout.trim());
        expect(parsed.hookSpecificOutput).toBeUndefined();
        expect(parsed.systemMessage).toContain('failed to start');
        expect(parsed.systemMessage).toContain('headless');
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

  test('pure fail-to-ask and session-kind fallback helpers preserve interactive ask and headless warning semantics', () => {
    const ask = failToAskDecision('unexpected hook error').decision;
    expect(formatClaudeDecision(ask, 'interactive')).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'ask',
        permissionDecisionReason: `${ask.hookSpecificOutput!.permissionDecisionReason} ${ASK_NOTE}`,
      },
    });
    expect(formatClaudeDecision(ask, 'headless')).toEqual({
      systemMessage: `${ask.hookSpecificOutput!.permissionDecisionReason} ${ASK_NOTE} Allowed without asking: this headless session has nobody to answer.`,
    });
    expect(fallbackSessionKindFromEnv({})).toBe('interactive');
    expect(fallbackSessionKindFromEnv({ CI: '1' })).toBe('headless');
    expect(fallbackSessionKindFromEnv({ CI: '1', GSTACK_SESSION_KIND: 'interactive' })).toBe('interactive');
    expect(fallbackSessionKindFromEnv({ GSTACK_HEADLESS: '1' })).toBe('headless');
    expect(fallbackSessionKindFromEnv({ GSTACK_SESSION_KIND: 'unattended' })).toBe('unattended');
  });
});
