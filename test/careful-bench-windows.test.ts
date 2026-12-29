import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EDGE_COMMANDS, generateCommands } from './helpers/hook-fuzz';
const ROOT = path.resolve(import.meta.dir, '..');
const HOOK = 'hosts/claude/hooks/destructive-guard-hook.ts';
const state = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-'));
const run = (root: string, command: string) => new Promise<{ out: string; ms: number }>((done) => {
  const start = performance.now();
  const p = spawn(process.execPath, [path.join(root, HOOK)], { cwd: state, env: { ...process.env, GSTACK_STATE_ROOT: state, GSTACK_HOME: state }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stdin.on('error', () => {});
  p.on('close', (code) => done({ out: `${code} ${out}`, ms: performance.now() - start }));
  p.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'x', tool_name: 'Bash', cwd: state, tool_input: { command, description: 'd' } }));
});
const OLD = path.join(ROOT, 'bench-old');
const mid = (a: number[], p = 0.5) => Math.round(a.sort((x, y) => x - y)[Math.floor(a.length * p)]!);
const say = (s: string) => { console.log(`(bench) ${s}`); if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${s}\n`); fs.appendFileSync(path.join(ROOT, '.context', 'free-test-logs', 'gstack-free-test-bench.log'), `${s}\n`); };
const ORDINARY = ['npm test', 'git status && git diff --stat', 'ls -la src | head -20', 'cd app && bun run build', 'node scripts/x.mjs --out dist', 'cat package.json | jq .name', 'git commit -m "Fix the header"', "grep -rn 'TODO' src"];
test('times', async () => {
  fs.mkdirSync(path.join(ROOT, '.context', 'free-test-logs'), { recursive: true });
  const one: [number[], number[]] = [[], []], eight: [number[], number[]] = [[], []];
  for (const r of [OLD, ROOT]) await run(r, 'npm test');
  for (let i = 0; i < 6; i++) for (const c of ORDINARY) for (const [k, r] of [[0, OLD], [1, ROOT]] as const) one[k].push((await run(r, c)).ms);
  for (let i = 0; i < 6; i++) for (const [k, r] of [[0, OLD], [1, ROOT]] as const) eight[k].push(...(await Promise.all(ORDINARY.map((c) => run(r, c)))).map((x) => x.ms));
  say(`${process.platform}: one at a time median old ${mid(one[0])} ms new ${mid(one[1])} ms, p95 ${mid(one[0], .95)} / ${mid(one[1], .95)}; 8 at once median ${mid(eight[0])} / ${mid(eight[1])}, p95 ${mid(eight[0], .95)} / ${mid(eight[1], .95)}`);
}, 900_000);
test('same answers', async () => {
  const commands = [...EDGE_COMMANDS, ...ORDINARY, ...generateCommands(Number(process.env.BENCH_N ?? 260), 5930)];
  let different = 0; const kinds: Record<string, number> = {};
  for (let i = 0; i < commands.length; i += 4) await Promise.all(commands.slice(i, i + 4).map(async (c) => {
    const [a, b] = [await run(OLD, c), await run(ROOT, c)];
    const kind = /"permissionDecision":"(\w+)"/.exec(a.out)?.[1] ?? 'pass'; kinds[kind] = (kinds[kind] ?? 0) + 1;
    if (a.out !== b.out) { different++; say(`DIFFERENT ${JSON.stringify(c)}\n old ${a.out}\n new ${b.out}`); }
  }));
  say(`${commands.length} commands ${JSON.stringify(kinds)}, different: ${different}`);
  expect(different).toBe(0);
}, 1_200_000);
