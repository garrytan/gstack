import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseClaudeCodeResult, runClaudeCode } from '../lib/claude-code';
import { classifyOutsideReview } from '../lib/outside-review-result';
import { gateOutcomeLine } from '../lib/gate-outcomes';

const ROOT = path.resolve(import.meta.dir, '..');
const DIR = mkdtempSync(path.join(tmpdir(), 'claude-code-runner-'));
const FAKE = path.join(DIR, 'fake claude.ts');
const DESCENDANT = path.join(DIR, 'pipe holder.ts');
const CAPTURE = path.join(DIR, 'capture.json');
const PID = path.join(DIR, 'descendant.pid');
const ACTOR_STAGES = path.join(DIR, 'actor-stages.jsonl');
const DESCENDANT_STAGES = path.join(DIR, 'descendant-stages.jsonl');
const DIR_IDENTITY = lstatSync(DIR, { bigint: true });
const RESOLVED_DIR = realpathSync(DIR);

// Publish readiness only after the grandchild has initialized and flushed both
// inherited pipes; a PID returned by spawn alone does not establish that state.
// The pid lands by rename, so a poller that sees the file sees the whole pid
// (Free Tests 39694715116: an existence poll read the empty file as pid 0).
writeFileSync(DESCENDANT, `
import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
const record = stage => {
  if (process.env.FAKE_MODE === 'timeout') {
    try { appendFileSync(${JSON.stringify(DESCENDANT_STAGES)}, JSON.stringify({ stage, atUnixMs: Date.now(), processNs: process.hrtime.bigint().toString(), pid: process.pid }) + '\\n'); } catch {}
  }
};
record('descendant_start');
await Bun.sleep(Number(process.env.DESCENDANT_DELAY_MS || 0));
setInterval(() => {}, 1000);
await new Promise(resolve => process.stdout.write(' ', resolve));
record('stdout_flushed');
await new Promise(resolve => process.stderr.write(' ', resolve));
record('stderr_flushed');
writeFileSync(process.env.PID_FILE! + '.tmp', String(process.pid));
renameSync(process.env.PID_FILE! + '.tmp', process.env.PID_FILE!);
record('pid_published');
`);

writeFileSync(FAKE, `
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
const record = (stage, pid = process.pid) => {
  if (process.env.FAKE_MODE === 'timeout') {
    try { appendFileSync(${JSON.stringify(ACTOR_STAGES)}, JSON.stringify({ stage, atUnixMs: Date.now(), processNs: process.hrtime.bigint().toString(), pid }) + '\\n'); } catch {}
  }
};
record('actor_start');
const prompt = await Bun.stdin.text();
record('stdin_read');
writeFileSync(process.env.CAPTURE!, JSON.stringify({args:process.argv.slice(2),prompt,cwd:process.cwd(),model:process.env.ANTHROPIC_MODEL,auth:process.env.ANTHROPIC_API_KEY}));
const mode = process.env.FAKE_MODE;
if (mode === 'startup-timeout') {
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
if (mode === 'timeout' || mode === 'descendant' || mode === 'escaped') {
  rmSync(process.env.PID_FILE!, { force: true });
  // libuv on Windows kills non-detached children when this fake exits. The
  // drain fixture must survive that exit so its inherited pipes remain open.
  const child = spawn(process.execPath, [process.env.DESCENDANT!], {stdio:['ignore','inherit','inherit'],
    detached:mode === 'escaped' || (process.platform === 'win32' && mode === 'descendant')});
  record('descendant_spawn_requested');
  child.once('spawn', () => record('descendant_spawned', child.pid));
  child.once('exit', () => record('descendant_exited', child.pid));
  const readyBy = Date.now() + 2000;
  while (!existsSync(process.env.PID_FILE!)) {
    if (child.exitCode !== null || Date.now() >= readyBy) {
      record('readiness_failed');
      throw new Error('Descendant did not initialize its inherited pipes');
    }
    await Bun.sleep(5);
  }
  record('readiness_observed');
  if (mode === 'timeout') await new Promise(() => {});
}
if (mode === 'auth') { process.stderr.write('Not logged in. Please run claude /login.'); process.exit(1); }
if (mode === 'overflow') {
  const block = Buffer.alloc(1024 * 1024, 120);
  for(let i=0;i<18;i++) { process.stdout.write(block); process.stderr.write(block); }
  await new Promise(() => {});
}
if (mode === 'payment' || mode === 'http401' || mode === 'http401-402-fields' || mode === 'usage-limit') {
  const reply = mode === 'payment' ? 'API Error: 402 Payment Required {"error":{"message":"API key allowance exhausted"}}' : mode === 'usage-limit' ? 'Claude AI usage limit reached|1763600000' : 'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}';
  const fields = mode === 'http401-402-fields' ? { session_id: '5c1e-402a-9b7f', duration_ms: 402, total_cost_usd: 0.402 } : { session_id: 'session-123' };
  process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: reply, ...fields }));
  process.exit(1);
}
if (mode === 'malformed') { process.stdout.write('broken JSON'); process.exit(0); }
if (mode === 'array') { process.stdout.write('[]'); process.exit(0); }
if (mode === 'null') { process.stdout.write('null'); process.exit(0); }
const result = {
  result: mode === 'empty' ? '  ' : mode === 'large-success' ? 'x'.repeat(2 * 1024 * 1024) : '[P1] Seeded defect in changed.ts',
  is_error:mode === 'error',
  session_id:'session-123',
  usage:{input_tokens:12,output_tokens:34,cache_read_input_tokens:5},
  modelUsage:{'claude-first':{inputTokens:4},'claude-fallback':{inputTokens:8}},
};
const payload = mode === 'verbose-success'
  ? [
      { type: 'system', subtype: 'init', session_id: 'session-123' },
      { type: 'assistant', message: { content: [{ type: 'text', text: '[P1] Seeded defect in changed.ts' }] }, session_id: 'session-123' },
      { type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } },
      { type: 'result', subtype: 'success', ...result },
    ]
  : result;
await new Promise(resolve => process.stdout.write(JSON.stringify(payload),resolve));
process.exit(mode === 'nonzero' ? 7 : 0);
`);

afterAll(() => rmSync(DIR, { recursive: true, force: true }));

function env(mode = 'success'): NodeJS.ProcessEnv {
  return { ...process.env, GSTACK_CLAUDE_BIN: process.execPath, GSTACK_CLAUDE_BIN_ARGS: JSON.stringify([FAKE]),
    FAKE_MODE: mode, CAPTURE, PID_FILE: PID, DESCENDANT, ANTHROPIC_MODEL: 'configured-model', ANTHROPIC_API_KEY: 'fake-test-credential' };
}

function run(mode = 'success', extra: Partial<Parameters<typeof runClaudeCode>[0]> = {}) {
  return runClaudeCode({cwd:DIR, access:'none', timeoutMs:5000, prompt:'review this', env:env(mode), ...extra});
}

function capture() { return JSON.parse(readFileSync(CAPTURE, 'utf8')); }

function timeoutStageReceipt(file: string): object {
  try {
    const directory = lstatSync(DIR, { bigint: true });
    if (directory.isSymbolicLink() || directory.dev !== DIR_IDENTITY.dev || directory.ino !== DIR_IDENTITY.ino || realpathSync(DIR) !== RESOLVED_DIR || ![ACTOR_STAGES, DESCENDANT_STAGES].includes(file)) return { available: false, reason: 'identity_mismatch' };
    const state = lstatSync(file);
    if (!state.isFile() || state.isSymbolicLink() || state.size > 4096) return { available: false, reason: 'invalid_receipt' };
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    if (lines.length > 16) return { available: false, reason: 'invalid_receipt' };
    const stages = [];
    for (const line of lines) {
      let event;
      try { event = JSON.parse(line); } catch { return { available: false, reason: 'incomplete_receipt', stages }; }
      if (!event || !['actor_start', 'stdin_read', 'descendant_spawn_requested', 'descendant_spawned', 'descendant_exited', 'readiness_failed', 'readiness_observed', 'descendant_start', 'stdout_flushed', 'stderr_flushed', 'pid_published'].includes(event.stage) || !Number.isSafeInteger(event.atUnixMs) || event.atUnixMs <= 0 || typeof event.processNs !== 'string' || !/^\d{1,24}$/.test(event.processNs) || !Number.isSafeInteger(event.pid) || event.pid <= 0) return { available: false, reason: 'invalid_receipt', stages };
      stages.push({ stage: event.stage, atUnixMs: event.atUnixMs, processNs: event.processNs, pid: event.pid });
    }
    return { available: true, stages };
  } catch (error) {
    return { available: false, reason: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'not_published' : 'inspection_failed' };
  }
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    // Linux can leave a killed orphan briefly as a zombie before init reaps it.
    if (process.platform === 'linux') return !['Z', 'X'].includes(readFileSync(`/proc/${pid}/stat`, 'utf8').split(' ')[2]);
    return true;
  } catch { return false; }
}

/** The descendant's published pid: a positive integer in the pid file, or undefined while unpublished. */
function publishedPid(): number | undefined {
  let text: string;
  try { text = readFileSync(PID, 'utf8'); } catch { return undefined; }
  return /^[1-9]\d*$/.test(text) ? Number(text) : undefined;
}

async function expectDescendantDead() {
  const pid = Number(readFileSync(PID, 'utf8'));
  try {
    for (let i = 0; i < 20 && running(pid); i++) await Bun.sleep(25);
    expect(running(pid)).toBe(false);
  } finally {
    cleanupDescendant();
  }
}

function cleanupDescendant() {
  let pid: number;
  try { pid = Number(readFileSync(PID, 'utf8')); } catch { return; }
  if (Number.isSafeInteger(pid) && pid > 0 && running(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* Exited after the liveness check. */ }
  }
}

describe('Claude Code restricted execution', () => {
  test('timeout stage diagnostics retain only bounded safe fixture events', () => {
    const event = { stage: 'actor_start', atUnixMs: 123, processNs: '123', pid: process.pid };
    try {
      expect(timeoutStageReceipt(ACTOR_STAGES)).toEqual({ available: false, reason: 'not_published' });
      writeFileSync(ACTOR_STAGES, JSON.stringify({ ...event, secret: 'sensitive-sentinel' }) + '\n');
      expect(timeoutStageReceipt(ACTOR_STAGES)).toEqual({ available: true, stages: [event] });
      writeFileSync(ACTOR_STAGES, JSON.stringify(event) + '\n{"stage":');
      expect(timeoutStageReceipt(ACTOR_STAGES)).toEqual({ available: false, reason: 'incomplete_receipt', stages: [event] });
      writeFileSync(ACTOR_STAGES, JSON.stringify({ ...event, stage: 'sensitive-sentinel' }));
      expect(JSON.stringify(timeoutStageReceipt(ACTOR_STAGES))).not.toContain('sensitive-sentinel');
      writeFileSync(ACTOR_STAGES, 'x'.repeat(4097));
      expect(timeoutStageReceipt(ACTOR_STAGES)).toEqual({ available: false, reason: 'invalid_receipt' });
      expect(timeoutStageReceipt(CAPTURE)).toEqual({ available: false, reason: 'identity_mismatch' });
    } finally { rmSync(ACTOR_STAGES, { force: true }); }
  });

  test('explicit model override stays one literal argument across access modes and resume', async () => {
    const model = 'custom-model "quoted" $(touch /never)';
    for (const access of ['none', 'read-only'] as const) {
      const result = await run('success', { access, resume: 'session-123', env: { ...env(), GSTACK_CLAUDE_MODEL: model } });
      expect(result.status).toBe('completed');
      const args = capture().args;
      expect(args.filter((arg: string) => arg === '--model')).toHaveLength(1);
      expect(args[args.indexOf('--model') + 1]).toBe(model);
      expect(args[args.indexOf('--resume') + 1]).toBe('session-123');
      expect(capture().auth).toBe('fake-test-credential');
    }
    await run('success', { env: { ...env(), GSTACK_CLAUDE_MODEL: undefined } });
    expect(capture().args).not.toContain('--model');
    expect(capture().model).toBe('configured-model');
  });

  test('stdin stays literal; explicit tools, MCP and hook restrictions preserve configured auth/model', async () => {
    const prompt = 'quotes "\' `touch /never` $(touch /never)\nEOF\n--dangerously-skip-permissions';
    const result = await run('success', {prompt});
    expect(result.status).toBe('completed');
    expect(capture().prompt).toBe(prompt);
    expect(capture().cwd).toBe(DIR);
    expect(capture().model).toBe('configured-model');
    expect(capture().auth).toBe('fake-test-credential');
    const args = capture().args;
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    const capability = args[args.indexOf('--append-system-prompt') + 1];
    expect(capability).toContain('No tools are available');
    expect(capability).toContain('Do not attempt or simulate tool calls');
    expect(capability).toContain('If essential context is missing, identify it explicitly');
    expect(capability).not.toContain(prompt);
    expect(args).toContain('--disable-slash-commands');
    expect(args).toContain('--strict-mcp-config');
    expect(JSON.parse(args[args.indexOf('--mcp-config') + 1])).toEqual({mcpServers:{}});
    expect(JSON.parse(args[args.indexOf('--settings') + 1])).toEqual({disableAllHooks:true, env:{CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD:'1'}});
    expect(args[args.indexOf('--disallowedTools') + 1]).toBe('mcp__*');
    expect(args).not.toContain('--model');
    expect(args).not.toContain('--resume');
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args).not.toContain(prompt);
    expect(result.modelUsage).toEqual({'claude-first':{inputTokens:4},'claude-fallback':{inputTokens:8}});
    expect(result.usage).toEqual({input_tokens:12,output_tokens:34,cache_read_input_tokens:5});
    expect(result.model).toBeUndefined();
    expect(result.session_id).toBe('session-123');
  });

  test("the project's settings stay out, except its deny rules", async () => {
    const main = path.join(DIR, 'main');
    const project = path.join(DIR, 'worktree');
    for (const dir of [path.join(main, '.claude'), path.join(main, '.git', 'worktrees', 'w'), path.join(project, '.claude')]) mkdirSync(dir, {recursive:true});
    writeFileSync(path.join(main, '.git', 'worktrees', 'w', 'commondir'), '../..\n');
    writeFileSync(path.join(project, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'w')}\n`);
    writeFileSync(path.join(main, '.claude', 'settings.local.json'), JSON.stringify({permissions:{deny:['Read(secrets/**)']}}));
    writeFileSync(path.join(project, '.claude', 'settings.json'), JSON.stringify({
      model:'other', permissions:{allow:['Bash'], deny:['Read(./.env)','Read(/conf/**)','Read(//etc/**)', 7]},
    }));
    writeFileSync(path.join(project, '.claude', 'settings.local.json'), '{not json');
    expect((await run('success', {access:'read-only', cwd:project})).status).toBe('completed');
    const args = capture().args;
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('user');
    expect(args[args.indexOf('--add-dir') + 1]).toBe('.');
    expect(JSON.parse(args[args.indexOf('--settings') + 1])).toEqual({
      disableAllHooks:true, env:{CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD:'1'}, permissions:{deny:['Read(./.env)','Read(./conf/**)','Read(//etc/**)','Read(secrets/**)']},
    });
    expect((await run('success', {access:'none', cwd:project})).status).toBe('completed');
    expect(JSON.parse(capture().args[capture().args.indexOf('--settings') + 1]).permissions).toBeUndefined();
  });

  test('consult exposes only file reading tools and preserves a literal resume argument', async () => {
    const resume = 'session " with spaces $(touch /never)';
    expect((await run('success', {access:'read-only', resume})).status).toBe('completed');
    const args = capture().args;
    expect(args[args.indexOf('--tools') + 1]).toBe('Read,Grep,Glob');
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('Read,Grep,Glob');
    expect(args).not.toContain('--append-system-prompt');
    expect(args[args.indexOf('--resume') + 1]).toBe(resume);
    expect(args).not.toContain('--no-session-persistence');
  });

  test('PATH command overrides and argument prefixes resolve in the invocation environment', async () => {
    const cliEnv = env();
    cliEnv.GSTACK_CLAUDE_BIN = path.basename(process.execPath);
    cliEnv.PATH = `${path.dirname(process.execPath)}${path.delimiter}${cliEnv.PATH}`;
    expect((await run('success', {env:cliEnv})).status).toBe('completed');
    expect(capture().args[0]).toBe('-p');
  });

  test('WSL-style launcher prefixes remain ordered literal argv entries', async () => {
    const cliEnv = env();
    cliEnv.GSTACK_CLAUDE_BIN_ARGS = JSON.stringify([FAKE,'claude','--configured-option','a value with spaces']);
    expect((await run('success',{env:cliEnv})).status).toBe('completed');
    expect(capture().args.slice(0,4)).toEqual(['claude','--configured-option','a value with spaces','-p']);
  });

  test('missing CLI and broken absolute overrides have distinct actionable failures', async () => {
    const missing = await run('success', {env:{PATH:DIR}});
    expect(missing.status).toBe('unavailable');
    expect(missing.error?.code).toBe('not-found');
    expect(missing.error?.message).toContain('GSTACK_CLAUDE_BIN');
    const broken = await run('success', {env:{GSTACK_CLAUDE_BIN:path.join(DIR,'missing-cli')}});
    expect(broken.status).toBe('unavailable');
    expect(broken.error?.code).toBe('spawn');
  });

  for (const [mode, code] of [
    ['auth','authentication'], ['nonzero','exit'], ['error','provider-error'],
    ['malformed','invalid-json'], ['array','invalid-response'], ['null','invalid-response'], ['empty','empty-response'],
  ]) {
    test(`${mode} cannot become a successful review`, async () => {
      const result = await run(mode);
      expect(result.status).not.toBe('completed');
      expect(result.result).toBe('');
      expect(result.error?.code).toBe(code);
      if (mode === 'auth') expect(result.error?.message).toContain('interactively');
    });
  }

  test('a 402 from the provider is a budget stop, not a login; a 401 stays an authentication failure', async () => {
    const budget = await run('payment');
    expect([budget.status, budget.error?.code]).toEqual(['unavailable', 'budget']);
    expect(budget.error?.message).toContain('API Error: 402 Payment Required');
    expect(budget.error?.message).toContain('allowance');
    expect(budget.error?.message).not.toMatch(/log ?in|authenticat/i);
    const auth = await run('http401');
    expect([auth.status, auth.error?.code]).toEqual(['unavailable', 'authentication']);
  });

  test('a 401 whose result JSON carries 402 in other fields stays authentication; a usage limit is not called a 402', async () => {
    const auth = await run('http401-402-fields');
    expect([auth.status, auth.error?.code]).toEqual(['unavailable', 'authentication']);
    const quota = await run('usage-limit');
    expect([quota.status, quota.error?.code]).toEqual(['unavailable', 'budget']);
    expect(quota.error?.message).toContain('Claude AI usage limit reached');
    expect(quota.error?.message).not.toMatch(/402|payment required/i);
  });

  test('the combined stdout/stderr limit terminates a noisy CLI', async () => {
    const result = await run('overflow');
    expect(result.status).toBe('error');
    expect(result.error?.code).toBe('output-limit');
    expect(result.stderr!.length).toBeLessThanOrEqual(16 * 1024);
  });

  test('timeout kills its descendants and clears process signal listeners', async () => {
    rmSync(PID, { force: true });
    rmSync(ACTOR_STAGES, { force: true });
    rmSync(DESCENDANT_STAGES, { force: true });
    const before = ['SIGINT','SIGTERM','exit'].map(name => process.listenerCount(name));
    const startedAtUnixMs = Date.now();
    const startedProcessNs = process.hrtime.bigint().toString();
    let returned: { atUnixMs: number; processNs: string; timedOut: boolean } | undefined;
    const schedule = globalThis.setTimeout;
    let fireTimeout: (() => void) | undefined;
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
      if (delay !== 500) return schedule(callback, delay, ...args);
      fireTimeout = () => callback(...args);
      return schedule(() => {}, 0);
    });
    let invocation: ReturnType<typeof run>;
    try {
      invocation = run('timeout', {timeoutMs:500, env:{...env('timeout'), DESCENDANT_DELAY_MS:'750'}});
    } finally { timer.mockRestore(); }
    try {
      expect(fireTimeout).toBeDefined();
      const readyBy = Date.now() + 2000;
      while (publishedPid() === undefined && Date.now() < readyBy) await Bun.sleep(5);
      const descendantPid = publishedPid();
      expect(descendantPid, 'descendant never published its pid within the readiness window').toBeDefined();
      expect(running(descendantPid!)).toBe(true);
      const start = Date.now();
      const expire = fireTimeout!;
      fireTimeout = undefined;
      expire();
      const result = await invocation;
      returned = { atUnixMs: Date.now(), processNs: process.hrtime.bigint().toString(), timedOut: result.error?.code === 'timeout' };
      expect(result.status).toBe('unavailable');
      expect(result.error?.code).toBe('timeout');
      expect(Date.now() - start).toBeLessThan(2000);
      expect(['SIGINT','SIGTERM','exit'].map(name => process.listenerCount(name))).toEqual(before);
      await expectDescendantDead();
    } finally {
      console.error(JSON.stringify({ claudeTimeoutStages: { startedAtUnixMs, startedProcessNs, timeoutMs: 500, readinessMs: 2000, returned, pidPublished: existsSync(PID), actor: timeoutStageReceipt(ACTOR_STAGES), descendant: timeoutStageReceipt(DESCENDANT_STAGES) } }));
      fireTimeout?.();
      await invocation;
      cleanupDescendant();
    }
  });

  test('the real deadline bounds startup before descendant readiness', async () => {
    rmSync(PID, { force: true });
    const before = ['SIGINT','SIGTERM','exit'].map(name => process.listenerCount(name));
    const start = Date.now();
    const result = await run('startup-timeout', {timeoutMs:500});
    expect(result.status).toBe('unavailable');
    expect(result.error?.code).toBe('timeout');
    expect(Date.now() - start).toBeLessThan(2000);
    expect(['SIGINT','SIGTERM','exit'].map(name => process.listenerCount(name))).toEqual(before);
    expect(() => readFileSync(PID)).toThrow();
  });

  test('a child exiting with inherited pipes is unavailable within the drain deadline', async () => {
    rmSync(PID, { force: true });
    const start = Date.now();
    try {
      const result = await run('descendant');
      expect(result.status).toBe('unavailable');
      expect(result.error?.code).toBe('output-drain');
      expect(Date.now() - start).toBeLessThan(2000);
      // taskkill /T cannot discover an orphan after its parent has exited.
      // Windows termination is covered by the timeout case while the parent
      // is alive; cleanup below still runs if a drain assertion fails.
      if (process.platform !== 'win32') await expectDescendantDead();
    } finally { cleanupDescendant(); }
  });

  test.skipIf(process.platform === 'win32')('an escaped pipe holder cannot wedge draining or count as coverage', async () => {
    const start = Date.now();
    try {
      const result = await run('escaped');
      expect(result.status).toBe('unavailable');
      expect(result.error?.code).toBe('output-drain');
      expect(Date.now() - start).toBeLessThan(2000);
    } finally {
      cleanupDescendant();
    }
  });

  test('CLI exits nonzero for malformed responses and argument failures', () => {
    const cli = path.join(ROOT, 'bin/gstack-claude-code');
    for (const mode of ['success','malformed','error','auth']) {
      const result = spawnSync(process.execPath, [cli,'--cwd',DIR,'--access','none','--timeout-ms','5000'], {
        env:env(mode), input:'a prompt', encoding:'utf8', timeout:10000,
      });
      expect(result.status).toBe(mode === 'success' ? 0 : 1);
      expect(JSON.parse(result.stdout).status === 'completed').toBe(mode === 'success');
    }
    const invalid = spawnSync(process.execPath, [cli,'--access','write'], {encoding:'utf8', timeout:5000});
    expect(invalid.status).toBe(1);
    expect(JSON.parse(invalid.stdout).error.code).toBe('arguments');
  });

  test('CLI flushes a large successful JSON response before exiting', () => {
    const result = spawnSync(process.execPath, [path.join(ROOT,'bin/gstack-claude-code'),'--cwd',DIR,'--access','none','--timeout-ms','5000'], {
      env:env('large-success'), input:'prompt', encoding:'utf8', timeout:10000, maxBuffer:8 * 1024 * 1024,
    });
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.status).toBe('completed');
    expect(parsed.result.length).toBe(2 * 1024 * 1024);
  });
});

describe('Claude Code budget stops (GST-3188)', () => {
  test('exit 0 with subtype error_during_execution and a 402 in result is a budget stop, not a generic provider error', () => {
    const stdout = JSON.stringify({ type: 'result', subtype: 'error_during_execution', result: 'API Error: 402 Payment Required {"error":{"message":"API key allowance exhausted"}}', session_id: 's-1' });
    const result = parseClaudeCodeResult(stdout, '', 0);
    expect([result.status, result.error?.code]).toEqual(['unavailable', 'budget']);
    expect(result.stderr).toContain('402 Payment Required');
  });

  test('a Claude Code usage limit is reported as budget_exhausted, never with Codex\'s usage-limit message', () => {
    const failed = parseClaudeCodeResult(JSON.stringify({ type: 'result', is_error: true, result: 'Claude AI usage limit reached|1763600000' }), '', 1);
    const verdict = classifyOutsideReview({ text: '', gate: 'review', exit: 1, stderr: failed.stderr });
    expect([verdict.verdict, verdict.reason]).toEqual(['unavailable', 'budget_exhausted']);
    expect(gateOutcomeLine('Claude Code outside review', verdict.reason!, verdict.detail)).not.toMatch(/Codex|GSTACK_CODEX/);
  });
});

describe('Claude Code verbose event arrays', () => {
  const verboseEvents = (finalResult: Record<string, unknown>, extraPrefix: Record<string, unknown>[] = []) => JSON.stringify([
    { type: 'system', subtype: 'init', session_id: 'session-verbose', tools: ['Read', 'Grep', 'Glob'] },
    ...extraPrefix,
    { type: 'assistant', message: { content: [{ type: 'text', text: 'draft review text' }] }, session_id: 'session-verbose' },
    { type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } },
    finalResult,
  ]);

  test('accepts a verbose event array ending in a single result event and preserves metadata', () => {
    const stdout = verboseEvents({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: '[P1] Null dereference in parser',
      session_id: 'session-verbose',
      usage: { input_tokens: 100, output_tokens: 40 },
      modelUsage: { 'claude-opus': { inputTokens: 100, outputTokens: 40 } },
      model: 'claude-opus',
    });
    const parsed = parseClaudeCodeResult(stdout, '', 0);
    expect(parsed).toEqual({
      status: 'completed',
      provider: 'claude-code',
      result: '[P1] Null dereference in parser',
      session_id: 'session-verbose',
      usage: { input_tokens: 100, output_tokens: 40 },
      modelUsage: { 'claude-opus': { inputTokens: 100, outputTokens: 40 } },
      model: 'claude-opus',
      exit_code: 0,
    });
  });

  test('accepts a single-element event array containing only the final result event', () => {
    const parsed = parseClaudeCodeResult(JSON.stringify([
      { type: 'result', subtype: 'success', is_error: false, result: 'clean review', session_id: 's-only' },
    ]), '', 0);
    expect(parsed.status).toBe('completed');
    expect(parsed.result).toBe('clean review');
    expect(parsed.session_id).toBe('s-only');
  });

  test('end-to-end runner and CLI complete cleanly when Claude Code emits a verbose event array', async () => {
    const runnerResult = await run('verbose-success');
    expect(runnerResult.status).toBe('completed');
    expect(runnerResult.result).toBe('[P1] Seeded defect in changed.ts');
    expect(runnerResult.session_id).toBe('session-123');
    expect(runnerResult.usage).toEqual({ input_tokens: 12, output_tokens: 34, cache_read_input_tokens: 5 });
    expect(runnerResult.modelUsage).toEqual({ 'claude-first': { inputTokens: 4 }, 'claude-fallback': { inputTokens: 8 } });

    const cliResult = spawnSync(process.execPath, [path.join(ROOT, 'bin/gstack-claude-code'), '--cwd', DIR, '--access', 'none', '--timeout-ms', '5000'], {
      env: env('verbose-success'), input: 'a prompt', encoding: 'utf8', timeout: 10000,
    });
    expect(cliResult.status).toBe(0);
    const parsed = JSON.parse(cliResult.stdout);
    expect(parsed.status).toBe('completed');
    expect(parsed.result).toBe('[P1] Seeded defect in changed.ts');
    expect(parsed.session_id).toBe('session-123');
  });

  test('preserves provider errors, error subtypes, empty responses, and exit codes from the final result event', () => {
    const providerErr = parseClaudeCodeResult(verboseEvents({
      type: 'result', is_error: true, result: 'Upstream overloaded', session_id: 's-err', usage: { input_tokens: 5 },
    }), '', 0);
    expect([providerErr.status, providerErr.error?.code, providerErr.session_id]).toEqual(['error', 'provider-error', 's-err']);
    expect(providerErr.error?.message).toContain('Upstream overloaded');
    expect(providerErr.usage).toEqual({ input_tokens: 5 });

    const subtypeErr = parseClaudeCodeResult(verboseEvents({
      type: 'result', subtype: 'error_max_turns', is_error: false, result: 'Reached max turns', session_id: 's-turns',
    }), '', 0);
    expect([subtypeErr.status, subtypeErr.error?.code, subtypeErr.session_id]).toEqual(['error', 'provider-error', 's-turns']);

    const empty = parseClaudeCodeResult(verboseEvents({
      type: 'result', subtype: 'success', is_error: false, result: '   ', session_id: 's-empty',
    }), '', 0);
    expect([empty.status, empty.error?.code, empty.session_id]).toEqual(['error', 'empty-response', 's-empty']);

    const nonzero = parseClaudeCodeResult(verboseEvents({
      type: 'result', subtype: 'success', is_error: false, result: 'partial text', session_id: 's-exit',
    }), 'warning on stderr', 7);
    expect([nonzero.status, nonzero.error?.code, nonzero.exit_code, nonzero.session_id]).toEqual(['error', 'exit', 7, 's-exit']);
    expect(nonzero.error?.message).toContain('code 7');
    expect(nonzero.error?.message).toContain('partial text');
    expect(nonzero.stderr).toBe('warning on stderr');
  });

  test('preserves budget stops and authentication failures even after >4 KiB of preceding verbose events', () => {
    const padding = { type: 'system', subtype: 'init', detail: 'x'.repeat(5000) };

    const budget = parseClaudeCodeResult(verboseEvents({
      type: 'result',
      subtype: 'error_during_execution',
      result: 'API Error: 402 Payment Required {"error":{"message":"API key allowance exhausted"}}',
      session_id: 's-402',
    }, [padding]), '', 0);
    expect([budget.status, budget.error?.code, budget.session_id]).toEqual(['unavailable', 'budget', 's-402']);
    expect(budget.stderr).toContain('402 Payment Required');

    const quota = parseClaudeCodeResult(verboseEvents({
      type: 'result', is_error: true, result: 'Claude AI usage limit reached|1763600000', session_id: 's-quota',
    }, [padding]), '', 1);
    expect([quota.status, quota.error?.code, quota.session_id]).toEqual(['unavailable', 'budget', 's-quota']);
    const verdict = classifyOutsideReview({ text: '', gate: 'review', exit: 1, stderr: quota.stderr });
    expect([verdict.verdict, verdict.reason]).toEqual(['unavailable', 'budget_exhausted']);

    const auth = parseClaudeCodeResult(verboseEvents({
      type: 'result',
      is_error: true,
      result: 'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
      session_id: '5c1e-402a-9b7f',
      duration_ms: 402,
      total_cost_usd: 0.402,
    }, [padding]), '', 1);
    expect([auth.status, auth.error?.code, auth.session_id]).toEqual(['unavailable', 'authentication', '5c1e-402a-9b7f']);

    const authFieldOnly = parseClaudeCodeResult(verboseEvents({
      type: 'result',
      is_error: true,
      error: 'authentication_failed',
      session_id: 's-auth-field',
    }, [padding]), '', 1);
    expect([authFieldOnly.status, authFieldOnly.error?.code, authFieldOnly.session_id]).toEqual(['unavailable', 'authentication', 's-auth-field']);

    const sdkErrorsBudget = parseClaudeCodeResult(verboseEvents({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['API Error: 402 Payment Required {"error":{"message":"API key allowance exhausted"}}'],
      session_id: 's-sdk-402',
    }, [padding]), '', 0);
    expect([sdkErrorsBudget.status, sdkErrorsBudget.error?.code, sdkErrorsBudget.session_id]).toEqual(['unavailable', 'budget', 's-sdk-402']);
    expect(sdkErrorsBudget.stderr).toContain('402 Payment Required');

    const sdkErrorsQuota = parseClaudeCodeResult(verboseEvents({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['Claude AI usage limit reached|1763600000'],
      session_id: 's-sdk-quota',
    }, [padding]), '', 1);
    expect([sdkErrorsQuota.status, sdkErrorsQuota.error?.code, sdkErrorsQuota.session_id]).toEqual(['unavailable', 'budget', 's-sdk-quota']);

    const sdkErrorsGeneric = parseClaudeCodeResult(verboseEvents({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['Upstream rate queue exhausted'],
      session_id: 's-sdk-generic',
    }, [padding]), '', 0);
    expect([sdkErrorsGeneric.status, sdkErrorsGeneric.error?.code, sdkErrorsGeneric.session_id]).toEqual(['error', 'provider-error', 's-sdk-generic']);
    expect(sdkErrorsGeneric.error?.message).toContain('Upstream rate queue exhausted');
  });

  test('does not scan rejected JSON array stdout on non-zero exit for budget or auth phrases', () => {
    const truncatedTranscript = JSON.stringify([
      { type: 'system', subtype: 'init', session_id: 's-trunc' },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'API Error: 402 Payment Required and unauthorized access' }] } },
    ]);
    const parsed = parseClaudeCodeResult(truncatedTranscript, '', 1);
    expect(parsed.status).toBe('error');
    expect(parsed.error?.code).toBe('exit');
    expect(parsed.exit_code).toBe(1);
    expect(parsed.error?.message).not.toContain('402 Payment Required');

    const withStderrAuth = parseClaudeCodeResult(truncatedTranscript, 'Not logged in. Please run claude /login.', 1);
    expect([withStderrAuth.status, withStderrAuth.error?.code]).toEqual(['unavailable', 'authentication']);

    const partialArray = truncatedTranscript.slice(0, -1);
    const signaledPartial = parseClaudeCodeResult(partialArray, '', null);
    expect([signaledPartial.status, signaledPartial.error?.code, signaledPartial.exit_code]).toEqual(['error', 'exit', null]);
    expect(signaledPartial.error?.message).toContain('a signal');
    expect(signaledPartial.error?.message).not.toContain('402 Payment Required');
    expect(signaledPartial.stderr).toBeUndefined();

    const nonzeroPartial = parseClaudeCodeResult(partialArray, '', 1);
    expect([nonzeroPartial.status, nonzeroPartial.error?.code]).toEqual(['error', 'exit']);

    const zeroPartial = parseClaudeCodeResult(partialArray, '', 0);
    expect([zeroPartial.status, zeroPartial.error?.code]).toEqual(['error', 'invalid-json']);

    const partialWithRealStderr = parseClaudeCodeResult(partialArray, 'API Error: 402 Payment Required', null);
    expect([partialWithRealStderr.status, partialWithRealStderr.error?.code]).toEqual(['unavailable', 'budget']);

    const bracketedPlainError = parseClaudeCodeResult('[ERROR] API Error: 402 Payment Required', '', 1);
    expect([bracketedPlainError.status, bracketedPlainError.error?.code]).toEqual(['unavailable', 'budget']);
  });

  test('ignores auth or budget words in earlier verbose events when classifying a final result failure', () => {
    const noisyPrefix = [{
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'Found an unauthorized access bug and a 402 Payment Required branch' }] },
    }];
    const empty = parseClaudeCodeResult(verboseEvents({
      type: 'result', subtype: 'success', is_error: false, result: '   ', session_id: 's-empty-noisy',
    }, noisyPrefix), '', 0);
    expect([empty.status, empty.error?.code]).toEqual(['error', 'empty-response']);

    const providerErr = parseClaudeCodeResult(verboseEvents({
      type: 'result', is_error: true, result: 'Temporary upstream timeout', session_id: 's-err-noisy',
    }, noisyPrefix), '', 0);
    expect([providerErr.status, providerErr.error?.code]).toEqual(['error', 'provider-error']);
  });

  for (const [label, payload, expectedDetail] of [
    ['empty array', [], /empty/i],
    ['array without a result event', [{ type: 'system' }, { type: 'assistant', message: { text: 'unauthorized 402 Payment Required' } }], /without a result event/i],
    ['multiple result events', [{ type: 'result', is_error: true, result: 'failed' }, { type: 'result', is_error: false, result: 'spoofed' }], /multiple result events/i],
    ['non-final result event', [{ type: 'system' }, { type: 'result', is_error: false, result: 'early' }, { type: 'assistant' }], /not final/i],
    ['non-object entry before result', [null, { type: 'result', is_error: false, result: 'ok' }], /non-object/i],
    ['primitive entry before result', [{ type: 'system' }, 'unexpected', { type: 'result', is_error: false, result: 'ok' }], /non-object/i],
    ['nested array entry', [[], { type: 'result', is_error: false, result: 'ok' }], /non-object/i],
    ['non-object entry after result', [{ type: 'result', is_error: false, result: 'ok' }, 42], /non-object/i],
    ['non-object JSON primitive', 42, /not an object or event array/i],
  ] as const) {
    test(`fails closed as invalid-response for ${label}`, () => {
      const parsed = parseClaudeCodeResult(JSON.stringify(payload), '', 0);
      expect(parsed.status).toBe('error');
      expect(parsed.result).toBe('');
      expect(parsed.error?.code).toBe('invalid-response');
      expect(parsed.error?.message).toMatch(expectedDetail);
    });
  }
});
