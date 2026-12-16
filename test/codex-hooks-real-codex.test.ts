/**
 * A real Codex reads the hooks.json gstack writes (GST-3172) without calling an external model. Codex 0.170
 * skips the whole file when it holds a key it does not know, including the user's hooks. These tests use
 * a closed loopback port for startup hooks or a scripted loopback provider for tool and Stop hooks.
 * Skips without codex 0.170+ on PATH, unless
 * GSTACK_REQUIRE_CODEX=1 (the codex-hooks CI job), where a missing codex fails instead.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { runBashSync, runScriptSync } from '../lib/script-invocation';

const ROOT = path.resolve(import.meta.dir, '..');
const version = (() => {
  const r = spawnSync('codex', ['--version'], { encoding: 'utf8', timeout: 30_000 });
  return /^codex-cli (\d+)\.(\d+)\.(\d+)/m.exec(r.stdout ?? '');
})();
const usable = !!version && (Number(version[1]) > 0 || Number(version[2]) >= 170);
const required = process.env.GSTACK_REQUIRE_CODEX === '1';

let dir = '';
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-real-codex-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const home = () => path.join(dir, 'codex');
const marker = () => path.join(dir, 'user-session-start');
const routeLog = () => path.join(dir, 'state', 'hooks', 'skill-route.log');

/** The user's own SessionStart hook, then gstack's three groups through gstack-settings-hook's Codex format. */
function install(): void {
  fs.mkdirSync(home(), { recursive: true });
  fs.writeFileSync(path.join(home(), 'hooks.json'), JSON.stringify({
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'touch ' + marker(), timeout: 5 }] }] },
  }, null, 2));
  const hook = (args: string[]) => {
    const r = spawnSync('bash', [path.join(ROOT, 'bin', 'gstack-settings-hook'), ...args], {
      env: { PATH: process.env.PATH ?? '', HOME: dir, GSTACK_HOOKS_FORMAT: 'codex', CODEX_HOME: home() }, encoding: 'utf8', timeout: 30_000,
    });
    expect(r.status).toBe(0);
  };
  const shims = path.join(ROOT, 'hosts', 'codex', 'hooks');
  hook(['ensure-event', '--event', 'UserPromptSubmit', '--command', path.join(shims, 'codex-skill-route-hook'), '--source', 'gstack-skill-route', '--timeout', '5']);
  hook(['ensure-event', '--event', 'PreToolUse', '--command', path.join(shims, 'codex-destructive-guard-hook'), '--source', 'gstack-destructive-guard', '--matcher', 'Bash', '--timeout', '10']);
  hook(['ensure-event', '--event', 'PreToolUse', '--command', path.join(shims, 'codex-freeze-hook'), '--source', 'gstack-freeze', '--matcher', 'apply_patch', '--timeout', '10']);
  hook(['ensure-event', '--event', 'Stop', '--command', path.join(shims, 'codex-skill-contract-stop-hook'), '--source', 'gstack-skill-contract', '--timeout', '10']);
  const skills = path.join(dir, 'skills', 'gstack-review');
  fs.mkdirSync(skills, { recursive: true });
  fs.writeFileSync(path.join(skills, 'SKILL.md'), '---\nname: review\ndescription: Review a diff before it lands.\n---\n');
}

/** Run codex exec until both hooks would have fired (or Codex reached the network), then stop it. */
async function codexExec(extra: string[]): Promise<string> {
  const work = path.join(dir, 'work');
  fs.mkdirSync(work, { recursive: true });
  const child = spawn('codex', ['exec', '--skip-git-repo-check', ...extra, '-c', 'model_provider=gstack_null',
    '-c', 'model_providers.gstack_null={name="null",base_url="http://127.0.0.1:9/v1",wire_api="responses"}', 'please review my changes'], {
    cwd: work, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH ?? '', HOME: dir, CODEX_HOME: home(), OPENAI_API_KEY: 'sk-not-a-real-key', SHELL: '/bin/bash',
      GSTACK_STATE_ROOT: path.join(dir, 'state'), GSTACK_INSTALLED_SKILLS_DIR: path.join(dir, 'skills'),
      GSTACK_SKILL_ROUTING: 'on',
    },
  });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline && !/Reconnecting|stream error|error sending request/i.test(out)) await Bun.sleep(250);
  await Bun.sleep(1000);
  child.kill('SIGKILL');
  return out;
}

const sse = (data: Record<string, unknown>) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;

/** Run codex exec to completion against a local stub model that answers every turn at once; returns each request body. */
async function codexAgainstStub(prompt: string): Promise<string[]> {
  const bodies: string[] = [];
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    async fetch(req) {
      bodies.push(await req.text());
      const item = { type: 'message', id: 'msg_stub', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'stub', annotations: [] }] };
      const usage = { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 };
      return new Response(sse({ type: 'response.created', response: { id: 'resp_stub' } })
        + sse({ type: 'response.output_item.done', output_index: 0, item })
        + sse({ type: 'response.completed', response: { id: 'resp_stub', usage } }), { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  try {
    const work = path.join(dir, 'work');
    fs.mkdirSync(work, { recursive: true });
    const child = spawn('codex', ['exec', '--skip-git-repo-check', '--dangerously-bypass-hook-trust', '-c', 'model_provider=gstack_stub',
      '-c', `model_providers.gstack_stub={name="stub",base_url="http://127.0.0.1:${server.port}/v1",wire_api="responses"}`, prompt], {
      cwd: work, stdio: ['ignore', 'ignore', 'ignore'],
      env: {
        ...(process.platform === 'win32' ? process.env : { SHELL: '/bin/bash' }),
        PATH: process.env.PATH ?? '', HOME: dir, CODEX_HOME: home(), OPENAI_API_KEY: 'sk-not-a-real-key',
        GSTACK_STATE_ROOT: path.join(dir, 'state'), GSTACK_INSTALLED_SKILLS_DIR: path.join(home(), 'skills'),
        GSTACK_SKILL_ROUTING: 'on',
      },
    });
    const killer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    await new Promise(resolve => child.on('close', resolve));
    clearTimeout(killer);
  } finally {
    server.stop(true);
  }
  return bodies;
}

// Codex can expand an 8.3 path that Bun leaves short. Check the file identity
// before trusting hooks or writing to the reported config layer.
function sameFile(reported: string | undefined, expected: string): boolean {
  if (!reported) return false;
  const actual = fs.statSync(reported, { bigint: true, throwIfNoEntry: false });
  const fixture = fs.statSync(expected, { bigint: true });
  return actual?.dev === fixture.dev && actual.ino === fixture.ino && fixture.ino !== 0n;
}

type HookList = {
  hooks: { key: string; command?: string; sourcePath: string; enabled: boolean; currentHash: string; trustStatus: string }[];
  warnings: string[];
  errors: unknown[];
};

async function withCodexHookConfig<T>(
  env: NodeJS.ProcessEnv,
  use: (call: <R>(method: string, params: object) => Promise<R>) => Promise<T>,
): Promise<T> {
  const child = spawn('codex', ['--disable', 'plugins', 'app-server'], { cwd: dir, env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  const lines = createInterface({ input: child.stdout });
  const replies = new Map<number, { result: unknown; error?: { message: string } }>();
  let startError: Error | undefined;
  child.on('error', error => { startError = error; });
  lines.on('line', line => {
    const message = JSON.parse(line);
    if (typeof message.id === 'number') replies.set(message.id, message);
  });
  let id = 0;
  const send = (message: object) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  async function call<R>(method: string, params: object): Promise<R> {
    const requestId = ++id;
    send({ id: requestId, method, params });
    const deadline = Date.now() + 20_000;
    while (!replies.has(requestId) && !startError && child.exitCode === null && Date.now() < deadline) await Bun.sleep(50);
    const reply = replies.get(requestId);
    if (!reply || reply.error) throw new Error(method + ': ' + (reply?.error?.message ?? startError?.message ?? 'no response'));
    return reply.result as R;
  }
  try {
    await call('initialize', { clientInfo: { name: 'gstack-test', version: '1' } });
    send({ method: 'initialized' });
    return await use(call);
  } finally {
    lines.close();
    child.kill();
    await closed;
  }
}

/** Codex's own view of its hook keys, hashes, and trust status. */
function listHooks(): Promise<HookList> {
  const env = { PATH: process.env.PATH ?? '', HOME: dir, CODEX_HOME: home(), OPENAI_API_KEY: 'sk-not-a-real-key' };
  return withCodexHookConfig(env, async call => (await call<{ data: HookList[] }>('hooks/list', { cwds: [dir] })).data[0]!);
}

/** Run setup's Windows launcher and hook gate without doing a full install. */
function registerWindowsHooks(env: NodeJS.ProcessEnv, commands: Record<string, string>, gates: string[]): void {
  const setup = fs.readFileSync(path.join(ROOT, 'setup'), 'utf8').replace(/\r\n/g, '\n');
  const launcher = /^_codex_windows_hook_command\(\) \{\n[\s\S]*?^\}/m.exec(setup)?.[0];
  const gate = /^_codex_hook_gate\(\) \{\n[\s\S]*?^\}/m.exec(setup)?.[0];
  if (!launcher || !gate) throw new Error('Windows hook setup functions not found');
  const script = path.join(dir, 'register-win-codex-hook.sh');
  fs.writeFileSync(script, [
    '#!/usr/bin/env bash', 'set -euo pipefail', 'GSTACK_BUN_CONFIG=NUL', 'log() { echo "$*"; }', launcher, gate,
    'IS_WINDOWS=1; CODEX_HOOKS_READY=1; NO_TEAM_MODE=0; _CODEX_HOOKS_CHANGED=0',
    ...gates.map(key => '_codex_hook_gate ' + key + ' on test'), '',
  ].join('\n'), { mode: 0o700 });
  const result = runScriptSync(script, [], {
    env: { ...env, ...commands, CODEX_HOME: home(),
      CODEX_SETTINGS_HOOK: path.join(ROOT, 'bin/gstack-settings-hook').replaceAll('\\', '/'),
      CODEX_HOOKS_FILE: path.join(home(), 'hooks.json').replaceAll('\\', '/') },
    encoding: 'utf8', timeout: 60_000,
  });
  expect(result.status, result.stderr || result.stdout).toBe(0);
}

describe.skipIf(!usable && !required)('real codex reads the hooks.json gstack writes', () => {
  test('codex 0.170 or newer is on PATH', () => {
    expect(version?.[0] ?? 'no codex on PATH').toMatch(/^codex-cli /);
    expect(usable).toBe(true);
  });

  test("Codex runs the user's hook and gstack's routing hook from the merged file", async () => {
    install();
    const out = await codexExec(['--dangerously-bypass-hook-trust']);
    expect(fs.existsSync(marker())).toBe(true);
    expect(fs.readFileSync(routeLog(), 'utf8')).toMatch(/event=routed skill=review .*host=codex/);
    expect(out).not.toContain('failed to parse hooks config');
  }, 90_000);

  test("the routing hint names the skill the way Codex lists it, and that $mention loads the skill's body", async () => {
    install();
    const skill = path.join(home(), 'skills', 'gstack-review');
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: review\ndescription: Review a diff before it lands.\n---\nREAL_CODEX_SKILL_BODY\n');
    const [routed] = await codexAgainstStub('please review my changes');
    const hinted = /this request fits the ([A-Za-z0-9_:-]+) skill/.exec(routed ?? '')?.[1];
    expect(hinted).toBe('review');
    expect(routed).toContain(`- ${hinted}: Review a diff before it lands. (file: `);
    expect((await codexAgainstStub(`$${hinted} look at this`)).join('\n')).toContain('REAL_CODEX_SKILL_BODY');
    expect((await codexAgainstStub('$gstack-review look at this')).join('\n')).not.toContain('REAL_CODEX_SKILL_BODY');
  }, 200_000);

  test('Codex accepts readable commandWindows alongside command with zero schema warnings or errors', async () => {
    install();
    const shims = path.join(ROOT, 'hosts', 'codex', 'hooks');
    const winCmd = "& 'C:/Program Files/Git/bin/bash.exe' --noprofile --norc -- 'C:/Users/Jane Doe/.codex/skills/gstack/hosts/codex/hooks/codex-skill-route-hook'";
    const r = runBashSync(
      'exec "$HOOK" ensure-event --event UserPromptSubmit --command "$CMD" --source gstack-skill-route --timeout 5 --command-windows "$WIN_CMD"',
      {
        env: {
          ...process.env,
          HOME: dir,
          GSTACK_HOOKS_FORMAT: 'codex',
          CODEX_HOME: home(),
          HOOK: path.join(ROOT, 'bin', 'gstack-settings-hook'),
          CMD: path.join(shims, 'codex-skill-route-hook'),
          WIN_CMD: winCmd,
        },
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    expect(r.status, r.stderr).toBe(0);
    const listed = await listHooks();
    expect(listed.warnings).toEqual([]);
    expect(listed.errors).toEqual([]);
    expect(listed.hooks.length).toBeGreaterThanOrEqual(4);
    if (process.platform !== 'win32') {
      const out = await codexExec(['--dangerously-bypass-hook-trust']);
      expect(fs.existsSync(marker())).toBe(true);
      expect(fs.readFileSync(routeLog(), 'utf8')).toMatch(/event=routed skill=review .*host=codex/);
      expect(out).not.toContain('failed to parse hooks config');
    }
  }, 120_000);

  test.skipIf(process.platform !== 'win32' || !usable)('native Codex runs the readable Windows Bash launcher and passes the hook payload on stdin', async () => {
    fs.mkdirSync(home(), { recursive: true });
    const file = path.join(home(), 'hooks.json');
    const sh = path.join(dir, "hook %PATH% & O'Brien", 'hosts', 'codex', 'hooks', 'codex-skill-route-hook');
    const payload = sh + '.payload';
    fs.mkdirSync(path.dirname(sh), { recursive: true });
    fs.writeFileSync(sh, '#!/usr/bin/env bash\ncat > "$0.payload"\n');
    const fallback = sh.replaceAll('\\', '/');
    fs.writeFileSync(file, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: fallback }] }] } }));
    registerWindowsHooks(process.env, { CODEX_ROUTE_HOOK: fallback }, ['skill_routing']);
    const entries = JSON.parse(fs.readFileSync(file, 'utf8')).hooks.UserPromptSubmit;
    expect(entries).toHaveLength(1);
    const cmdWin: string = entries[0].hooks[0].commandWindows;
    expect(cmdWin).toContain('--noprofile --norc --');
    expect(cmdWin).not.toMatch(/-EncodedCommand|-enc\b/i);
    expect((await codexAgainstStub('Windows hook fixture')).length).toBeGreaterThan(0);
    expect(JSON.parse(fs.readFileSync(payload, 'utf8'))).toMatchObject({ hook_event_name: 'UserPromptSubmit', prompt: 'Windows hook fixture' });
  }, 120_000);

  test.skipIf(process.platform !== 'win32' || !usable)('one fresh Windows Codex session runs freeze, guard, and skill contract under normal trust', async () => {
    const work = path.join(dir, 'work');
    const state = path.join(dir, 'state');
    const allowed = path.join(work, 'allowed');
    const skillDir = path.join(home(), 'skills', 'gstack-review');
    for (const fixtureDir of [state, allowed, skillDir, path.join(dir, 'tmp')]) fs.mkdirSync(fixtureDir, { recursive: true });
    const skillFile = path.join(skillDir, 'SKILL.md');
    fs.writeFileSync(skillFile, '---\nname: gstack-review\ndescription: Local review fixture.\n---\nLOCAL_REVIEW_FIXTURE\n');
    fs.writeFileSync(path.join(state, 'freeze-dir.txt'), allowed.replaceAll('\\', '/') + '\n');
    fs.writeFileSync(path.join(state, 'config.yaml'), 'skill_contracts: on\ndestructive_guard: on\nupdate_check: false\n');

    // Keep Codex, Git, and GStack on disposable state without inheriting credentials or switches.
    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      /^(PATH|PATHEXT|SystemRoot|SystemDrive|windir|ComSpec|OS|ProgramFiles(?:\(x86\))?|ProgramW6432|ProgramData)$/i.test(name)));
    Object.assign(env, {
      HOME: dir, USERPROFILE: dir, APPDATA: path.join(dir, 'AppData/Roaming'), LOCALAPPDATA: path.join(dir, 'AppData/Local'),
      TEMP: path.join(dir, 'tmp'), TMP: path.join(dir, 'tmp'), CODEX_HOME: home(), GSTACK_STATE_ROOT: state,
      OPENAI_API_KEY: 'sk-not-a-real-key', DO_NOT_TRACK: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'),
    });
    const shim = (name: string) => path.join(ROOT, 'hosts/codex/hooks', name).replaceAll('\\', '/');
    const commands = {
      CODEX_FREEZE_HOOK: shim('codex-freeze-hook'),
      CODEX_GUARD_HOOK: shim('codex-destructive-guard-hook'),
      CODEX_CONTRACT_HOOK: shim('codex-skill-contract-stop-hook'),
    };
    registerWindowsHooks(env, commands, ['freeze', 'destructive_guard', 'skill_contracts']);
    const config = path.join(home(), 'config.toml');
    fs.writeFileSync(config, '[features]\nhooks = true\n\n[analytics]\nenabled = false\n');
    await withCodexHookConfig(env, async call => {
      const list = async () => {
        const result = (await call<{ data: HookList[] }>('hooks/list', { cwds: [work] })).data[0]!;
        expect(result.errors).toEqual([]);
        expect(result.warnings).toEqual([]);
        return result.hooks;
      };
      const hooks = await list();
      expect(hooks).toHaveLength(3);
      for (const hook of hooks) {
        expect(sameFile(hook.sourcePath, path.join(home(), 'hooks.json')), hook.sourcePath).toBe(true);
        expect(hook.command).toContain('--noprofile --norc --');
        expect(hook.trustStatus).toBe('untrusted');
        expect(hook.currentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
      }
      for (const command of Object.values(commands)) expect(hooks.filter(h => h.command?.endsWith("'" + command + "'"))).toHaveLength(1);
      const { layers } = await call<{ layers: { name: { type: string; file?: string; profile?: string }; version: string }[] }>(
        'config/read', { includeLayers: true, cwd: work });
      const layer = layers.find(l => l.name.type === 'user' && !l.name.profile && sameFile(l.name.file, config));
      if (!layer?.name.file || !layer.version) throw new Error('Could not find the disposable Codex config layer');
      const value = Object.fromEntries(hooks.map(h => [h.key, { trusted_hash: h.currentHash }]));
      await call('config/batchWrite', {
        filePath: layer.name.file, expectedVersion: layer.version,
        edits: [{ keyPath: 'hooks.state', value, mergeStrategy: 'upsert' }],
      });
      expect((await list()).map(h => [h.key, h.currentHash, h.trustStatus, h.enabled]))
        .toEqual(hooks.map(h => [h.key, h.currentHash, 'trusted', true]));
    });

    const patch = (call: string, file: string) => ({
      type: 'custom_tool_call', id: 'ctc_' + call, call_id: call, name: 'apply_patch',
      input: '*** Begin Patch\n*** Add File: ' + file + '\n+fixture\n*** End Patch\n',
    });
    const shell = (call: string, cmd: string) => ({
      type: 'function_call', id: 'fc_' + call, call_id: call, name: 'exec_command', arguments: JSON.stringify({ cmd, workdir: work }),
    });
    const message = (id: string, text: string) => ({
      type: 'message', id, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }],
    });
    // The stub only emits these fixture operations. A missed deny can only address a nonexistent local Git target.
    const replies = [
      patch('outside', 'outside.txt'), patch('inside', 'allowed/inside.txt'),
      shell('guard', 'git push --force ./nonexistent-fixture-remote.git main'),
      shell('skill', "Get-Content -LiteralPath '" + skillFile.replaceAll('\\', '/').replaceAll("'", "''") + "'"),
      message('msg_incomplete', 'Fixture review done.'), message('msg_followup', 'Fixture follow-up received.'),
    ];
    const outputs = new Map<string, string>();
    let turn = 0;
    let stopFeedback = '';
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname !== '/v1/responses' || turn >= replies.length) return new Response('Unexpected fixture request', { status: 400 });
        const body = await req.json() as { input?: { type: string; call_id?: string; output?: unknown }[] };
        for (const entry of body.input ?? []) {
          if (entry.call_id && entry.type.endsWith('_output')) outputs.set(entry.call_id, String(entry.output));
        }
        const item = replies[turn++];
        if (item.id === 'msg_followup') stopFeedback = JSON.stringify(body.input);
        const id = 'resp_' + turn;
        return new Response(sse({ type: 'response.created', response: { id } })
          + sse({ type: 'response.output_item.done', output_index: 0, item })
          + sse({ type: 'response.completed', response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }),
          { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    try {
      // Keep the inside-edit control independent of Windows sandbox setup. Hook trust stays enabled.
      const child = spawn('codex', ['exec', '--disable', 'plugins', '--skip-git-repo-check', '-m', 'gpt-6.2-sol', '-s', 'danger-full-access',
        '-c', 'approval_policy="never"', '-c', 'web_search="disabled"', '-c', 'model_provider=gstack_stub',
        '-c', 'model_providers.gstack_stub={name="stub",base_url="http://127.0.0.1:' + server.port + '/v1",wire_api="responses",request_max_retries=0,stream_max_retries=0}',
        'Run the scripted local hook fixture.'], { cwd: work, env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      const timer = setTimeout(() => child.kill(), 60_000);
      try {
        const code = await new Promise<number | null>((resolve, reject) => {
          child.once('error', reject);
          child.once('close', resolve);
        });
        expect(code, stderr).toBe(0);
      } finally {
        clearTimeout(timer);
      }
      expect(outputs.get('outside')).toContain('Command blocked by PreToolUse hook: [freeze] Blocked');
      expect(fs.existsSync(path.join(work, 'outside.txt'))).toBe(false);
      expect(fs.readFileSync(path.join(allowed, 'inside.txt'), 'utf8').trim()).toBe('fixture');
      expect(outputs.get('guard')).toContain('Command blocked by PreToolUse hook: [careful]');
      expect(outputs.get('guard')).toContain('Force-push to the default branch (main)');
      expect(outputs.get('skill')).toContain('LOCAL_REVIEW_FIXTURE');
      expect(turn).toBe(replies.length);
      expect(stopFeedback).toMatch(/SKILL_CONTRACT_UNMET (?:gstack-)?review\b/);
    } finally {
      server.stop(true);
    }
  }, 180_000);

  test("removing gstack's group before yours leaves an empty group, and Codex still trusts your hook at the same key", async () => {
    fs.mkdirSync(home(), { recursive: true });
    const file = path.join(home(), 'hooks.json');
    const gstackGuard = path.join(home(), 'skills', 'gstack', 'hosts', 'codex', 'hooks', 'codex-destructive-guard-hook');
    const mine = { matcher: 'Bash', hooks: [{ type: 'command', command: '/usr/local/bin/my-guard', timeout: 3 }] };
    fs.writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: gstackGuard, timeout: 10 }] }, mine] } }, null, 2));
    const before = (await listHooks()).hooks.find(h => h.command === '/usr/local/bin/my-guard')!;
    expect(before.key).toBe(fs.realpathSync(file) + ':pre_tool_use:1:0');
    fs.writeFileSync(path.join(home(), 'config.toml'), '[hooks.state."' + before.key + '"]\ntrusted_hash = "' + before.currentHash + '"\n');
    expect((await listHooks()).hooks.find(h => h.key === before.key)?.trustStatus).toBe('trusted');
    const r = spawnSync('bash', [path.join(ROOT, 'bin', 'gstack-settings-hook'), 'prune-stale', '--all'], {
      env: { PATH: process.env.PATH ?? '', HOME: dir, GSTACK_HOOKS_FORMAT: 'codex', CODEX_HOME: home() }, encoding: 'utf8', timeout: 30_000,
    });
    expect(r.status).toBe(0);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).hooks.PreToolUse).toEqual([{ hooks: [] }, mine]);
    const after = await listHooks();
    expect(after.warnings).toEqual([]);
    expect(after.errors).toEqual([]);
    expect(after.hooks.map(h => [h.key, h.trustStatus])).toEqual([[before.key, 'trusted']]);
    fs.writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [mine] } }, null, 2));
    expect((await listHooks()).hooks.map(h => [h.key.split(':').slice(-2).join(':'), h.trustStatus])).toEqual([['0:0', 'untrusted']]);
  }, 120_000);

  test('a hook path with ( in it runs under Codex instead of exiting 2, which Codex reads as a block on every prompt', async () => {
    install();
    const odd = path.join(dir, 'hooks(2)');
    fs.symlinkSync(path.join(ROOT, 'hosts', 'codex', 'hooks'), odd);
    const r = spawnSync('bash', [path.join(ROOT, 'bin', 'gstack-settings-hook'), 'ensure-event', '--event', 'UserPromptSubmit', '--command', path.join(odd, 'codex-skill-route-hook'), '--source', 'gstack-skill-route', '--timeout', '5'], {
      env: { PATH: process.env.PATH ?? '', HOME: dir, GSTACK_HOOKS_FORMAT: 'codex', CODEX_HOME: home() }, encoding: 'utf8', timeout: 30_000,
    });
    expect(r.status).toBe(0);
    const out = await codexExec(['--dangerously-bypass-hook-trust']);
    expect(fs.existsSync(marker())).toBe(true);
    expect(fs.readFileSync(routeLog(), 'utf8')).toMatch(/event=routed skill=review .*host=codex/);
    expect(out).not.toMatch(/blocked|exit code 2|syntax error/i);
  }, 90_000);

  test('real Codex enforces /freeze on apply_patch: blocks outside writes and moves, allows inside, allows after /unfreeze', async () => {
    install();
    const work = path.join(dir, 'freeze-work');
    const allowed = path.join(work, 'allowed');
    fs.mkdirSync(allowed, { recursive: true });
    fs.writeFileSync(path.join(allowed, 'inside.txt'), 'old\n');
    const state = path.join(dir, 'state');
    const set = spawnSync('bash', [path.join(ROOT, 'freeze', 'bin', 'freeze-state.sh'), 'set', allowed], {
      env: { PATH: process.env.PATH ?? '', HOME: dir, GSTACK_STATE_ROOT: state },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(set.status, set.stderr).toBe(0);

    const runApplyPatch = async (patch: string, extraArgs: string[] = ['--dangerously-bypass-hook-trust']) => {
      const sse = (data: Record<string, unknown>) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
      let turn = 0;
      let toolOutput = '';
      const server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        async fetch(req) {
          const body = JSON.parse(await req.text());
          turn++;
          const usage = { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 };
          if (turn === 1) {
            const item = { type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_ap', name: 'apply_patch', input: patch };
            return new Response(sse({ type: 'response.created', response: { id: 'resp_1' } })
              + sse({ type: 'response.output_item.done', output_index: 0, item })
              + sse({ type: 'response.completed', response: { id: 'resp_1', usage } }), { headers: { 'content-type': 'text/event-stream' } });
          }
          const outItem = (body.input ?? []).find((x: any) => x.call_id === 'call_ap' && String(x.type ?? '').includes('output'));
          toolOutput = String(outItem?.output ?? '');
          const item = { type: 'message', id: 'msg_2', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done', annotations: [] }] };
          return new Response(sse({ type: 'response.created', response: { id: 'resp_2' } })
            + sse({ type: 'response.output_item.done', output_index: 0, item })
            + sse({ type: 'response.completed', response: { id: 'resp_2', usage } }), { headers: { 'content-type': 'text/event-stream' } });
        },
      });
      let stderr = '';
      try {
        // Use danger-full-access in this hermetic local-stub test: Ubuntu 24.04 CI runners
        // restrict unprivileged user namespaces for bubblewrap under workspace-write, which
        // would block even allowed apply_patch writes after the PreToolUse hook approves.
        const child = spawn('codex', ['exec', '--skip-git-repo-check', ...extraArgs, '-m', 'gpt-6.2-sol', '-s', 'danger-full-access',
          '-c', 'model_provider=gstack_stub',
          '-c', `model_providers.gstack_stub={name="stub",base_url="http://127.0.0.1:${server.port}/v1",wire_api="responses"}`, 'apply the patch'], {
          cwd: work,
          stdio: ['ignore', 'ignore', 'pipe'],
          env: {
            PATH: process.env.PATH ?? '', HOME: dir, CODEX_HOME: home(), OPENAI_API_KEY: 'sk-not-a-real-key', SHELL: '/bin/bash',
            GSTACK_STATE_ROOT: state, GSTACK_INSTALLED_SKILLS_DIR: path.join(home(), 'skills'),
          },
        });
        child.stderr.on('data', d => { stderr += d; });
        const killer = setTimeout(() => child.kill('SIGKILL'), 60_000);
        await new Promise(resolve => child.on('close', resolve));
        clearTimeout(killer);
      } finally {
        server.stop(true);
      }
      return { toolOutput, stderr };
    };

    const blockedAdd = await runApplyPatch('*** Begin Patch\n*** Add File: outside.txt\n+nope\n*** End Patch');
    expect(fs.existsSync(path.join(work, 'outside.txt')), blockedAdd.toolOutput + '\n' + blockedAdd.stderr).toBe(false);
    expect(blockedAdd.toolOutput, blockedAdd.stderr).toContain('[freeze] Blocked');

    const blockedMove = await runApplyPatch('*** Begin Patch\n*** Update File: allowed/inside.txt\n*** Move to: escaped.txt\n@@\n-old\n+new\n*** End Patch');
    expect(fs.existsSync(path.join(work, 'escaped.txt')), blockedMove.toolOutput + '\n' + blockedMove.stderr).toBe(false);
    expect(fs.readFileSync(path.join(allowed, 'inside.txt'), 'utf8')).toBe('old\n');
    expect(blockedMove.toolOutput, blockedMove.stderr).toContain('[freeze] Blocked');

    const allowedAdd = await runApplyPatch('*** Begin Patch\n*** Add File: allowed/ok.txt\n+yes\n*** End Patch');
    expect(fs.existsSync(path.join(allowed, 'ok.txt')), allowedAdd.toolOutput + '\n' + allowedAdd.stderr).toBe(true);
    expect(allowedAdd.toolOutput, allowedAdd.stderr).not.toContain('[freeze] Blocked');

    const clear = spawnSync('bash', [path.join(ROOT, 'freeze', 'bin', 'freeze-state.sh'), 'clear'], {
      env: { PATH: process.env.PATH ?? '', HOME: dir, GSTACK_STATE_ROOT: state },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(clear.status, clear.stderr).toBe(0);
    const afterUnfreeze = await runApplyPatch('*** Begin Patch\n*** Add File: outside.txt\n+after-unfreeze\n*** End Patch');
    expect(fs.existsSync(path.join(work, 'outside.txt')), afterUnfreeze.toolOutput + '\n' + afterUnfreeze.stderr).toBe(true);
  }, 180_000);

  test('negative controls: an unknown key makes Codex skip the whole file, and untrusted hooks never run', async () => {
    install();
    const file = path.join(home(), 'hooks.json');
    const good = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, good.replace('"hooks": {', '"_gstack_source": "x",\n  "hooks": {'));
    await codexExec(['--dangerously-bypass-hook-trust']);
    expect(fs.existsSync(marker())).toBe(false);
    expect(fs.existsSync(routeLog())).toBe(false);
    fs.writeFileSync(file, good);
    await codexExec([]);
    expect(fs.existsSync(marker())).toBe(false);
    expect(fs.existsSync(routeLog())).toBe(false);
  }, 120_000);
});
