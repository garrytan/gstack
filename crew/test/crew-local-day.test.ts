/**
 * The owner's daily limit, the one Captain per project and the free wait of
 * crew/bin/gstack-crew, run as a Captain's session runs them: through the
 * command, with a stand-in for the claude CLI. No paid calls.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../../lib/bun-isolation';
import { reserve, settle } from '../../lib/spend-ledger';
import { priceCodexUsage } from '../lib/crew-local-spend';
import { runScriptSync, scriptInvocation } from '../../lib/script-invocation';

const CREW_BIN = path.resolve(import.meta.dir, '../bin/gstack-crew');
const top = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-crew-day-'));
const holders: Array<ReturnType<typeof spawn>> = [];
afterAll(() => {
  for (const p of holders) p.kill('SIGKILL');
  fs.rmSync(top, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

let n = 0;
let home: string, repo: string, state: string, env: NodeJS.ProcessEnv;
beforeEach(() => {
  const dir = path.join(top, String(n++));
  home = path.join(dir, 'home');
  repo = path.join(dir, 'repo');
  state = path.join(dir, 'state');
  for (const d of [home, path.join(repo, 'src'), state]) fs.mkdirSync(d, { recursive: true });
  const { CLAUDE_PID: _p, CLAUDE_CODE_SESSION_ID: _s, CLAUDE_CONFIG_DIR: _c, GSTACK_CREW_WORKER: _w, CODEX_SESSION_ID: _x, CODEX_THREAD_ID: _t, CODEX_HOME: _h, ...clean } = process.env;
  env = { ...clean, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  fs.writeFileSync(path.join(repo, 'src', 'a.txt'), 'a\n');
  for (const args of [['init', '-q', '-b', 'main'], ['add', '.'], ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'one']]) {
    expect(spawnSync('git', args, { cwd: repo, env, timeout: 15_000 }).status).toBe(0);
  }
  const worker = path.join(dir, 'claude.ts');
  fs.writeFileSync(worker, `import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
const prompt = fs.readFileSync(0, 'utf8');
const done = (total_cost_usd: number) => { console.log(JSON.stringify({ type: 'result', total_cost_usd })); process.exit(0); };
if (prompt.includes('START HELPERS')) {
  const r = spawnSync(process.execPath, [${JSON.stringify(CREW_BIN)}, 'start', '--lane', 'helper', '--harness', 'claude', '--prompt', 'x', '--repo', ${JSON.stringify(repo)}, '--state-dir', ${JSON.stringify(state)}], { encoding: 'utf8' });
  fs.writeFileSync(${JSON.stringify(path.join(dir, 'helper.txt'))}, r.status + ' ' + r.stderr);
  done(0.01);
}
if (prompt.includes('FAIL')) process.exit(3);
if (prompt.includes('SHOW ORDERS')) fs.writeFileSync(${JSON.stringify(path.join(dir, 'orders.txt'))}, process.argv[process.argv.indexOf('--append-system-prompt') + 1]!);
const free = ${JSON.stringify(path.join(dir, 'free'))};
if (prompt.includes('HOLD')) setInterval(() => { if (fs.existsSync(free) || (prompt.includes('HOLD FAST') && fs.existsSync(${JSON.stringify(path.join(dir, 'fast-release'))}))) done(0.5); }, 50);
else done(0.5);
`);
  env.GSTACK_CLAUDE_BIN = process.execPath;
  env.GSTACK_CLAUDE_BIN_ARGS = JSON.stringify([...bunIsolationArgs(), worker]);
});

const crew = (args: string[], more: NodeJS.ProcessEnv = {}) =>
  runScriptSync(CREW_BIN, [...args, '--repo', repo, '--state-dir', state], { cwd: repo, env: { ...env, ...more }, encoding: 'utf8', timeout: 60_000 });
const start = (lane: string, cap: number, prompt: string, more: NodeJS.ProcessEnv = {}, flags: string[] = []) =>
  crew(['start', '--detach', '--lane', lane, '--harness', 'claude', '--spend-cap', String(cap), '--timeout', '60', '--prompt', prompt, ...flags], more);
const lanes = () => JSON.parse(crew(['status', '--json']).stdout).lanes.map((v: any) => `${v.lane.id}:${v.lane.status}`).sort();
const letGo = () => fs.writeFileSync(path.join(path.dirname(home), 'free'), '');

/** A Captain's open Claude Code session: a live process, and the names Claude Code gives its commands. */
function session(id: string) {
  const p = spawn('sleep', ['300'], { stdio: 'ignore' });
  holders.push(p);
  return { env: { CLAUDE_PID: String(p.pid), CLAUDE_CODE_SESSION_ID: id }, close: () => new Promise<void>((ok) => { p.on('exit', () => ok()); p.kill('SIGKILL'); }) };
}
/** One paid answer in that session's transcript: a million fresh Opus input tokens. */
function answered(id: string, at: string, msg: string) {
  const dir = path.join(home, '.claude', 'projects', '-repo');
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, `${id}.jsonl`), JSON.stringify({ type: 'assistant', timestamp: at, message: { id: msg, model: 'claude-opus-5-6', usage: { input_tokens: 1_000_000, output_tokens: 0 } } }) + '\n');
}

const say = (id: string, row: object) => {
  const dir = path.join(home, '.claude', 'projects', '-repo');
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, `${id}.jsonl`), JSON.stringify(row) + '\n');
};
/** Answers as Claude Code writes them: fresh input, read from cache, written to cache, output, and whether the turn ended there. */
const real = (id: string, answers: Array<[number, number, number, number, 'end'?]>, name = 'a') => answers.forEach(([input_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens, end], i) =>
  say(id, { type: 'assistant', timestamp: new Date(Date.now() + 1_000 + i).toISOString(), message: { id: `${name}-${i}`, model: 'claude-opus-5-6', content: [], stop_reason: end ? 'end_turn' : 'tool_use', usage: { input_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens } } }));

describe('the daily limit', () => {
  test('a worker that the rest of the day cannot cover is not started, and the words say how to go on', () => {
    expect(crew(['limit', '--day', '3']).stdout).toContain('Left of the $3.00 for today: $3.00.');
    expect(start('one', 2, 'HOLD').status).toBe(0);
    const no = start('two', 2, 'HOLD');
    expect(no.status).toBe(2);
    for (const words of ['Worker "two" was not started', 'only $1.00 is left of the $3.00 for today', 'Held back for running workers: $2.00', 'wait for a running worker', 'smaller --spend-cap', 'ask the owner']) expect(no.stderr).toContain(words);
    expect(lanes()).toEqual(['one:running']);
    expect(spawnSync('git', ['branch', '--list', 'crew-local/two'], { cwd: repo, encoding: 'utf8', timeout: 15_000 }).stdout).toBe('');
    letGo();
    expect(crew(['wait']).stdout).toContain('Spent today: $0.50');
    expect(start('two', 2, 'go').status).toBe(0);
    crew(['wait']);
  }, 60_000);

  test("yesterday's money does not count, today's does", () => {
    crew(['limit', '--day', '3']);
    const file = path.join(state, 'spend.json');
    const at = (daysAgo: number) => { const d = new Date(); return daysAgo ? new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysAgo, 23, 59) : d; };
    const spent = (key: string, usd: number, daysAgo: number) => { reserve(file, key, usd, { now: at(daysAgo) }); settle(file, key, usd, { now: at(daysAgo) }); };
    spent('old', 50, 1);
    expect(start('one', 2.5, 'go').status).toBe(0);
    crew(['wait']);
    spent('new', 2, 0);
    const no = start('two', 1, 'go');
    expect(no.status).toBe(2);
    expect(no.stderr).toContain('$0.50 is left of the $3.00');
  }, 60_000);

  test("the Captain's own session counts from when it began to lead", () => {
    const cap = session('s-1');
    answered('s-1', new Date(Date.now() - 60_000).toISOString(), 'before');
    crew(['limit', '--day', '6'], cap.env);
    answered('s-1', new Date(Date.now() + 1_000).toISOString(), 'after');
    const day = JSON.parse(crew(['limit', '--json'], cap.env).stdout);
    expect(day.captain).toBeGreaterThan(0);
    answered('s-1', new Date(Date.now() + 1_000).toISOString(), 'after');
    answered('someone-else', new Date(Date.now() + 1_000).toISOString(), 'other');
    expect(JSON.parse(crew(['limit', '--json'], cap.env).stdout).captain).toBe(day.captain);
    const no = start('one', 6, 'go', cap.env);
    expect(no.status).toBe(2);
    expect(no.stderr).toContain(`the Captain's own session $${day.captain.toFixed(2)}`);
  }, 60_000);

  test('the Captain hears STOP before its own next answers take the day over, and no worker takes that money', () => {
    const cap = session('s-1');
    crew(['limit', '--day', '100'], cap.env);
    answered('s-1', new Date(Date.now() + 1_000).toISOString(), 'first');
    const { captain, captain_next } = JSON.parse(crew(['status', '--json'], cap.env).stdout).today;
    expect(captain_next).toBeGreaterThan(captain);
    expect(crew(['limit', '--day', String(captain + captain_next + 1)], cap.env).stdout).not.toContain('STOP: ');
    const no = start('one', 2, 'go', cap.env);
    expect(no.status).toBe(2);
    for (const words of ['only $1.00 is left', `Kept back for your own next answers: $${captain_next.toFixed(2)}`]) expect(no.stderr).toContain(words);
    expect(start('one', 0.9, 'go', cap.env).status).toBe(0);
    expect(crew(['wait'], cap.env).stdout).not.toContain('STOP: ');
    const near = crew(['limit', '--day', String(captain + captain_next)], cap.env).stdout;
    expect(near).toContain('Left of the');
    expect(near).toContain('STOP: ');
  }, 60_000);

  test('what Claude Code spends on its own calls counts too, and its own total once the session is closed', () => {
    const cap = session('s-1');
    const today = () => JSON.parse(crew(['limit', '--json'], cap.env).stdout).captain;
    crew(['limit', '--day', '6'], cap.env);
    // A real session of three turns: Claude Code's /cost said $0.2305, its answers alone come to $0.1974.
    real('s-1', [[2, 0, 28569, 102], [2, 28569, 298, 49, 'end'], [4, 28916, 11, 101], [2, 28927, 299, 267, 'end'], [4, 29493, 40, 223], [2, 29533, 448, 256, 'end']]);
    expect(Math.abs(today() - 0.2305)).toBeLessThan(0.01);
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{"promptSuggestionEnabled":false}');
    expect(today()).toBeCloseTo(0.1974, 3);
    fs.rmSync(path.join(home, '.claude', 'settings.json'));
    say('s-1', { type: 'cost-state', totalCostUSD: 0.2475 });
    expect(today()).toBeCloseTo(0.2475, 6);
  }, 60_000);

  test('the answer that runs the command counts, even when it is written down a moment later', async () => {
    const cap = session('s-1');
    const uses = [{ type: 'tool_use', id: 't', name: 'Bash' }];
    say('s-1', { type: 'user', timestamp: new Date(Date.now() - 2_000).toISOString(), message: { content: 'the goal' } });
    say('s-1', { type: 'assistant', timestamp: new Date(Date.now() - 1_000).toISOString(), message: { id: 'first', model: 'claude-opus-5-6', content: uses, usage: { input_tokens: 1_000_000, output_tokens: 0 } } });
    crew(['limit', '--day', '60'], cap.env);
    const now = () => new Date().toISOString();
    say('s-1', { type: 'user', timestamp: now(), message: { content: [{ type: 'tool_result', tool_use_id: 't' }] } });
    const file = path.join(home, '.claude', 'projects', '-repo', 's-1.jsonl');
    const row = JSON.stringify({ type: 'assistant', timestamp: now(), message: { id: 'second', model: 'claude-opus-5-6', content: uses, usage: { input_tokens: 1_000_000, output_tokens: 0 } } });
    const late = spawn('bash', ['-c', 'sleep 1; printf "%s\\n" "$1" >> "$2"', '_', row, file], { stdio: 'ignore' });
    expect(JSON.parse(crew(['limit', '--json'], cap.env).stdout).captain).toBeCloseTo(8, 1);
    late.kill();
  }, 60_000);

  test("everything since the owner's message with the goal counts, nothing before it", () => {
    const cap = session('s-1');
    const ago = (s: number) => new Date(Date.now() - s * 1_000).toISOString();
    const answer = (s: number, id: string) => say('s-1', { type: 'assistant', timestamp: ago(s), message: { id, model: 'claude-opus-5-6', content: [], usage: { input_tokens: 1_000_000, output_tokens: 0 } } });
    say('s-1', { type: 'user', timestamp: ago(90), message: { content: 'something else' } });
    answer(80, 'old');
    say('s-1', { type: 'user', timestamp: ago(60), message: { content: 'the goal' } });
    answer(50, 'reads the page');
    say('s-1', { type: 'user', isMeta: true, timestamp: ago(40), message: { content: [{ type: 'text', text: 'the page' }] } });
    say('s-1', { type: 'user', timestamp: ago(30), message: { content: [{ type: 'tool_result', tool_use_id: 't' }] } });
    answer(20, 'looks around');
    crew(['limit', '--day', '60'], cap.env);
    expect(JSON.parse(crew(['limit', '--json'], cap.env).stdout).captain).toBeCloseTo(8, 1);
  }, 60_000);

  test('STOP comes while there is still money to land, tell the owner and say no to one more job', () => {
    const cap = session('s-1');
    crew(['limit', '--day', '0.5'], cap.env);
    // Usage of a real 50-cent day that ended at $0.57 for the Captain alone: it heard STOP only when it had to say no.
    real('s-1', [[2, 13121, 10127, 254], [2, 23248, 1863, 1357], [2, 25111, 1886, 290], [2, 26997, 447, 36, 'end'], [4, 27480, 362, 649], [2, 27842, 4036, 479], [2, 31878, 742, 58, 'end'], [4, 32678, 368, 226], [2, 33046, 1340, 405]]);
    expect(crew(['status'], cap.env).stdout).not.toContain('STOP: ');
    real('s-1', [[2, 34386, 811, 506, 'end'], [4, 35703, 2470, 2146]], 'second-job');
    const out = crew(['status'], cap.env).stdout;
    expect(out).toContain('STOP: ');
    expect(out).toContain('say no in two or three lines');
    expect(start('one', 0.05, 'go', cap.env).status).toBe(2);
  }, 60_000);

  test('status says how much of what is left a new worker can have, and that is what start allows', () => {
    const cap = session('s-1');
    crew(['limit', '--day', '0.5'], cap.env);
    real('s-1', [[2, 13121, 10127, 254], [2, 23248, 1863, 1357], [2, 25111, 1886, 290], [2, 26997, 447, 36, 'end']]);
    const room = Number(/New workers can have \$(\d\.\d\d) of that/.exec(crew(['status'], cap.env).stdout)?.[1]);
    expect(room).toBeGreaterThan(0.05);
    expect(start('one', room + 0.01, 'go', cap.env).status).toBe(2);
    expect(start('two', room - 0.01, 'go', cap.env).status).toBe(0);
    crew(['wait']);
  }, 60_000);

  test('a limit file nobody can read stops the start, and no limit at all is said, not enforced', () => {
    const go = start('one', 2, 'go');
    expect(go.status, go.stderr).toBe(0);
    expect(crew(['wait']).stdout).toContain('No daily limit is set');
    fs.writeFileSync(path.join(state, 'daily-limit.json'), '{');
    expect(start('two', 2, 'go').status).toBe(2);
    expect(crew(['limit', '--day', '-1']).status).toBe(2);
  }, 60_000);
});

describe('one Captain per project', () => {
  test('a second open session is refused before it starts or stops anything, and can take over', () => {
    const first = session('s-1'), second = session('s-2');
    expect(crew(['captain'], first.env).status).toBe(0);
    expect(start('one', 2, 'HOLD', first.env).status).toBe(0);
    for (const args of [['captain'], ['limit', '--day', '99'], ['stop', '--all']]) {
      const no = crew(args, second.env);
      expect(no.status).toBe(2);
      for (const words of ['Another open Claude Code session has led', 'its workers now running: one', 'Nothing was started or changed', '--take-over']) expect(no.stderr).toContain(words);
      expect(no.stderr).toMatch(/Tell the owner that another session leads since \w{3} \d\d:\d\d \(1 min ago\)/);
    }
    expect(start('two', 2, 'go', second.env).status).toBe(2);
    expect(crew(['status'], second.env).status).toBe(0);
    expect(lanes()).toEqual(['one:running']);
    expect(crew(['captain', '--take-over'], second.env).status).toBe(0);
    expect(start('two', 2, 'go', first.env).stderr).toContain('Another open Claude Code session');
    letGo();
    crew(['wait']);
  }, 60_000);

  test('the second one recommends taking over only when the first has gone quiet', () => {
    const first = session('s-1'), second = session('s-2');
    const advice = () => /Recommend .*/.exec(crew(['captain'], second.env).stderr)?.[0];
    crew(['captain'], first.env);
    say('s-1', { type: 'user' });
    expect(advice()).toContain('leaving the job to the other one');
    const file = path.join(home, '.claude', 'projects', '-repo', 's-1.jsonl');
    const hourAgo = new Date(Date.now() - 3_600_000);
    const saved = JSON.parse(fs.readFileSync(path.join(state, 'state.json'), 'utf8'));
    saved.captain.last_at = saved.captain_sessions[0].last_at = hourAgo.toISOString();
    fs.writeFileSync(path.join(state, 'state.json'), JSON.stringify(saved));
    expect(advice()).toContain('leaving the job to the other one');
    fs.utimesSync(file, hourAgo, hourAgo);
    expect(advice()).toContain('taking over here');
    const live = path.join(home, '.claude', 'sessions', `${first.env.CLAUDE_PID}.json`);
    fs.mkdirSync(path.dirname(live), { recursive: true });
    fs.writeFileSync(live, '{"status":"busy"}');
    expect(advice()).toContain('leaving the job to the other one');
    fs.writeFileSync(live, '{"status":"idle"}');
    expect(advice()).toContain('taking over here');
  }, 60_000);

  test('after the first session was killed, the next one carries on and sees where the crew stands', async () => {
    const first = session('s-1'), next = session('s-2');
    crew(['limit', '--day', '9'], first.env);
    start('one', 2, 'go', first.env);
    crew(['wait']);
    fs.writeFileSync(path.join(state, 'CREW.md'), 'The owner lets workers merge.\n');
    await first.close();
    const on = crew(['captain'], next.env);
    expect(on.status, on.stderr).toBe(0);
    for (const words of ['The owner lets workers merge.', 'completed', '$9.00']) expect(on.stdout).toContain(words);
  }, 60_000);

  test.skipIf(process.platform !== 'linux')('a closed session that a container without an init keeps as a zombie is closed all the same', async () => {
    const parent = spawn('bash', ['-c', 'sleep 0.5 & echo $!; exec sleep 300'], { stdio: ['ignore', 'pipe', 'ignore'] });
    holders.push(parent);
    const pid = await new Promise<string>((ok) => parent.stdout!.once('data', (d) => ok(String(d).trim())));
    expect(crew(['limit', '--day', '5'], { CLAUDE_PID: pid, CLAUDE_CODE_SESSION_ID: 's-1' }).status).toBe(0);
    while (!/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'))) await Bun.sleep(50);
    expect(crew(['captain'], session('s-2').env).status).toBe(0);
  }, 60_000);

  test('a worker is told what its shell runs and how to commit, so it does not give up at the first refusal', () => {
    start('one', 2, 'SHOW ORDERS', {}, ['--allow-bash', 'make check']);
    crew(['wait']);
    const orders = fs.readFileSync(path.join(path.dirname(home), 'orders.txt'), 'utf8');
    for (const words of ['npm test', 'make check', 'git commit -m']) expect(orders).toContain(words);
  }, 60_000);

  test("with gstack's suggestions off it starts only when the owner named it", () => {
    const config = path.join(import.meta.dir, '../../bin/gstack-config');
    expect(runScriptSync(config, ['set', 'proactive', 'off'], { env, encoding: 'utf8' }).status).toBe(0);
    const unasked = crew(['captain']), asked = crew(['captain', '--asked']);
    expect(unasked.stdout).toContain('--asked');
    expect(unasked.stdout).not.toContain('WHERE THE CREW STANDS');
    expect(asked.stdout).toContain('WHERE THE CREW STANDS');
  }, 60_000);

  test('the page it is sent to after the last merge has the part it is told to start at', () => {
    const [, page, part] = crew(['captain']).stdout.match(/read (\S+SKILL\.md) and follow it from its part "([^"]+)"/)!;
    expect(fs.readFileSync(page!, 'utf8')).toContain(`\n## ${part}\n`);
  }, 60_000);

  test('a worker cannot start workers', () => {
    start('one', 2, 'START HELPERS');
    crew(['wait']);
    const said = fs.readFileSync(path.join(path.dirname(home), 'helper.txt'), 'utf8');
    expect(said).toStartWith('2 ');
    expect(said).toContain('You are worker "one", and only the Captain starts');
    expect(lanes()).toEqual(['one:completed']);
  }, 60_000);
});

describe.skipIf(process.platform === 'win32')('a Captain in Codex', () => {
  /** The command as Codex runs it: below a process named codex, with the thread's name in the environment. */
  const inCodex = (args: string[], thread: string, more: NodeJS.ProcessEnv = {}) => {
    const codex = path.join(path.dirname(home), 'codex');
    if (!fs.existsSync(codex)) fs.symlinkSync(Bun.which('bash')!, codex);
    return spawnSync(codex, ['-c', '"$@"; exit $?', 'codex', CREW_BIN, ...args, '--repo', repo, '--state-dir', state], { cwd: repo, env: { ...env, CODEX_THREAD_ID: thread, CODEX_SESSION_ID: thread, ...more }, encoding: 'utf8', timeout: 60_000 });
  };
  const usage = (input: number) => ({ total_token_usage: { input_tokens: input, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0 } });
  function rollout(thread: string, root: string, totals: Array<[string, number]>, turns: string[] = []) {
    const dir = path.join(home, '.codex', 'sessions', '2026', '01', '02');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `rollout-2026-01-02T03-04-05-${thread}.jsonl`), [
      { type: 'session_meta', payload: { id: thread, session_id: root } },
      { type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
      ...turns.map((timestamp) => ({ timestamp, type: 'event_msg', payload: { type: 'task_started' } })),
      ...totals.map(([timestamp, input]) => ({ timestamp, type: 'event_msg', payload: { type: 'token_count', info: usage(input) } })),
    ].map((row) => JSON.stringify(row)).join('\n') + '\n');
  }

  test('its own session counts from when it began to lead, its helpers included and other threads not', () => {
    const today = () => JSON.parse(inCodex(['limit', '--json'], 'c-1').stdout);
    expect(inCodex(['limit', '--day', '50'], 'c-1').status).toBe(0);
    const before = new Date(Date.now() - 60_000).toISOString(), after = new Date(Date.now() + 1_000).toISOString();
    rollout('c-1', 'c-1', [[before, 100_000]]);
    expect(today().captain).toBe(0);
    rollout('c-1', 'c-1', [[before, 100_000], [after, 200_000]]);
    const one = today().captain;
    expect(one).toBeGreaterThan(0);
    rollout('c-1', 'c-1', [[before, 100_000], [after, 200_000], [after, 200_000]]);
    rollout('c-9', 'c-9', [[after, 900_000]]);
    expect(today().captain).toBeCloseTo(one, 6);
    rollout('c-2', 'c-1', [[after, 100_000]]);
    expect(today().captain).toBeCloseTo(2 * one, 6);
  }, 60_000);

  test("everything since the owner's message with the goal counts in Codex too", () => {
    const ago = (s: number) => new Date(Date.now() - s * 1_000).toISOString();
    rollout('c-1', 'c-1', [[ago(80), 100_000], [ago(50), 300_000], [ago(20), 400_000]], [ago(90), ago(60)]);
    expect(inCodex(['limit', '--day', '50'], 'c-1').status).toBe(0);
    expect(JSON.parse(inCodex(['limit', '--json'], 'c-1').stdout).captain).toBeCloseTo(priceCodexUsage({ input_tokens: 300_000 }, 'gpt-6.3-astra')!, 6);
  }, 60_000);

  test('the dear first answers of a session do not count as the price of the next ones', () => {
    const at = (s: number) => new Date(Date.now() + s * 1_000).toISOString();
    expect(inCodex(['limit', '--day', '0.4'], 'c-1').status).toBe(0);
    // Three answers that filled the cache came to 13 cents; the next four read it at a tenth of the price.
    rollout('c-1', 'c-1', [[at(1), 5_500], [at(2), 11_000], [at(3), 16_500]]);
    const day = JSON.parse(inCodex(['limit', '--json'], 'c-1').stdout);
    expect(day.captain).toBeCloseTo(0.132, 3);
    expect(day.captain_next).toBeLessThan(0.16);
    expect(inCodex(['status'], 'c-1').stdout).not.toContain('STOP: ');
  }, 60_000);

  test('a worker is stopped in the middle of its turn at its cap, and what its answers cost is booked', () => {
    const cli = path.join(path.dirname(home), 'codex.ts');
    const day = path.join(home, '.codex', 'sessions', '2026', '01', '02');
    fs.writeFileSync(cli, `import * as fs from 'node:fs';
if (!process.argv.includes('exec')) process.exit(0);
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'w-1' }));
fs.mkdirSync(${JSON.stringify(day)}, { recursive: true });
const answers = (thread: string, root: string, ...inputs: number[]) => fs.writeFileSync(${JSON.stringify(day)} + '/rollout-' + thread + '.jsonl', [
  { type: 'session_meta', payload: { id: thread, session_id: root } },
  { type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
  ...inputs.map((input_tokens) => ({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens, cached_input_tokens: 0, output_tokens: 0 } } } })),
].map((row) => JSON.stringify(row)).join('\\n') + '\\n');
answers('other', 'other', 900_000_000);
answers('w-1', 'w-1', 100_000, 100_000);
setTimeout(() => answers('w-2', 'w-1', 1_000_000), 1_500);
setInterval(() => {}, 1_000);
`);
    const r = crew(['start', '--lane', 'one', '--harness', 'codex', '--spend-cap', '1', '--timeout', '45', '--prompt', 'x'], { GSTACK_CODEX_BIN: process.execPath, GSTACK_CODEX_BIN_ARGS: JSON.stringify([...bunIsolationArgs(), cli]) });
    const { lane } = JSON.parse(crew(['status', '--json']).stdout).lanes[0];
    expect(lane.stop_reason, r.stdout + r.stderr).toBe('spend_cap');
    const price = priceCodexUsage({ input_tokens: 1_100_000 }, 'gpt-6.3-astra')!;
    expect(lane.spent_usd).toBeCloseTo(price, 4);
  }, 60_000);

  test('it and a Claude Code session are two Captains', () => {
    const first = session('s-1');
    expect(crew(['captain'], first.env).status).toBe(0);
    const no = inCodex(['captain'], 'c-1', first.env);
    expect(no.status).toBe(2);
    expect(no.stderr).toContain('Another open Claude Code session has led');
    const on = inCodex(['captain', '--take-over'], 'c-1');
    expect(on.status, on.stderr).toBe(0);
    expect(inCodex(['captain', '--workers'], 'c-1').stdout).toContain('--harness codex');
  }, 60_000);

  test('where its process cannot be found, or no session is named, the owner hears what is not watched', () => {
    const lost = crew(['captain'], { CODEX_THREAD_ID: 'c-1' });
    expect(lost.stdout).toContain("a second Captain in this project isn't noticed");
    expect(crew(['captain']).stdout).toContain('your own session comes on top uncounted');
  }, 60_000);
});

/** gstack-crew wait in a process of its own; `looked` resolves once it has seen which workers run (it saves the state then, and nothing else does while they hold). */
async function startWait(first = false) {
  const saved = () => JSON.parse(fs.readFileSync(path.join(state, 'state.json'), 'utf8')).updated_at;
  const before = saved();
  const cmd = scriptInvocation(CREW_BIN, ['wait', ...(first ? ['--first'] : []), '--repo', repo, '--state-dir', state]);
  if (!cmd.ok) throw new Error(cmd.error);
  const w = { ended: false, out: Promise.resolve('') };
  w.out = new Promise<string>((ok) => {
    const p = spawn(cmd.cmd, cmd.argv, { env, cwd: repo });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('close', () => { w.ended = true; ok(out); });
  });
  while (saved() === before) await Bun.sleep(20);
  return w;
}
const until = async (lane: string) => { while (!lanes().includes(lane)) await Bun.sleep(50); };

test('wait ends when the last worker is done, or at once when one fails', async () => {
  start('one', 2, 'HOLD');
  await until('one:running');
  const waiting = await startWait();
  start('two', 2, 'FAIL');
  expect(crew(['wait']).stdout).toMatch(/two .*failed/);
  expect(waiting.ended).toBe(false);
  letGo();
  expect(await waiting.out).toMatch(/one .*completed/);
}, 60_000);

test('a worker that failed before the wait began ends that wait, and only that one; after a resume it counts again', async () => {
  start('one', 2, 'HOLD');
  await until('one:running');
  start('two', 2, 'FAIL');
  await until('two:failed');
  expect(crew(['wait']).stdout).toMatch(/two .*failed/);

  const waiting = await startWait();
  await Bun.sleep(500);
  expect(waiting.ended).toBe(false);
  expect(crew(['resume', '--detach', '--lane', 'two', '--spend-cap', '4']).status).toBe(0);
  await until('two:failed');
  expect(crew(['wait']).stdout).toMatch(/two .*failed/);
  letGo();
  expect(await waiting.out).toMatch(/one .*completed/);
}, 60_000);

test('a worker the Captain stopped before the wait does not end it', async () => {
  start('one', 2, 'HOLD');
  start('two', 2, 'HOLD');
  await until('two:running');
  crew(['stop', '--lane', 'two']);
  await until('one:running');
  const waiting = await startWait();
  await Bun.sleep(500);
  expect(waiting.ended).toBe(false);
  letGo();
  expect(await waiting.out).toMatch(/one .*completed/);
}, 60_000);

test('wait --first reports a finished sibling once even if it beat the wait', async () => {
  expect(start('slow', 2, 'HOLD').status).toBe(0);
  try {
    expect(start('fast', 2, 'DONE').status).toBe(0);
    await until('fast:completed');
    expect(crew(['wait', '--first']).stdout).toMatch(/fast .*completed/);
    const next = await startWait(true);
    await Bun.sleep(400);
    expect(next.ended).toBe(false);
    letGo();
    expect(await next.out).toMatch(/slow .*completed/);
  } finally { letGo(); }
}, 60_000);

test('first waits for a new completion after a normal wait; a slow sibling stays active', async () => {
  expect(start('old', 2, 'DONE').status).toBe(0);
  expect(crew(['wait']).stdout).toMatch(/old .*completed/);
  expect(start('slow', 2, 'HOLD').status).toBe(0);
  try {
    await until('slow:running');
    expect(start('fast', 2, 'HOLD FAST').status).toBe(0);
    await until('fast:running');
    const next = await startWait(true);
    await Bun.sleep(400);
    expect(next.ended).toBe(false);
    fs.writeFileSync(path.join(path.dirname(home), 'fast-release'), '');
    expect(await next.out).toMatch(/fast .*completed/);
    expect(lanes()).toContain('slow:running');
  } finally { letGo(); }
  await until('slow:completed');
}, 60_000);
