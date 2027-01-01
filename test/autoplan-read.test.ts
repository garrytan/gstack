/**
 * `gstack-autoplan read`: the one read of a plan by another company's model, as /autoplan runs it for a person.
 * Value: protects=the plan is in its file before anyone reads it, the owner's off switches, and an answer either way;
 *   fails_when=a read starts without a plan, goes out although reads are off, or a failed read stops the run or passes for one;
 *   seam=the real command against a local server.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-autoplan-read-'));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
const PLAN = '# Ten devices\n\nRaise the limit from 1 to 10.\n';
const say = (content: string) => () => Response.json({ model: 'gpt-6.3-astra', choices: [{ finish_reason: 'stop', message: { content } }], usage: { prompt_tokens: 100, completion_tokens: 50 } });

async function read(name: string, o: { plan?: string; reply?: () => Response; env?: Record<string, string>; author?: string } = {}) {
  const repo = path.join(TMP, name), home = path.join(TMP, `${name}-home`), file = path.join(repo, 'PLAN.md');
  fs.mkdirSync(repo, { recursive: true }); fs.mkdirSync(home, { recursive: true });
  Bun.spawnSync(['git', 'init', '-q', '-b', 'main'], { cwd: repo, timeout: 30_000 });
  if (o.plan !== undefined) fs.writeFileSync(file, o.plan);
  const seen: { prompt: string; kept: string[] }[] = [];
  const runs = path.join(repo, '.gstack', 'tmp', 'autoplan');
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const body = await req.json() as any;
    seen.push({ prompt: body.messages[0].content, kept: fs.readdirSync(runs).map(d => fs.readFileSync(path.join(runs, d, 'plan-read', 'plan.md'), 'utf8')) });
    return (o.reply ?? say('No points.'))();
  } });
  try {
    const p = Bun.spawn(['bun', path.join(ROOT, 'bin', 'gstack-autoplan'), 'read', '--plan', file, '--native-model', o.author ?? 'claude-opus-5-6'], {
      cwd: repo, stdout: 'pipe', stderr: 'pipe',
      env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, GSTACK_HOME: path.join(home, '.gstack'), GSTACK_STATE_ROOT: path.join(home, '.gstack'), GSTACK_CODEX_MODEL: 'gpt-6.3-astra', OPENAI_API_KEY: 'sk-test', OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/v1`, ...o.env },
    });
    const [stdout, stderr, status] = [await new Response(p.stdout).text(), await new Response(p.stderr).text(), await p.exited];
    return { repo, home, stdout, stderr, status, seen };
  } finally { server.stop(true); }
}

describe('gstack-autoplan read', () => {
  test('sends the whole plan once, keeps a copy of what was read, and prints the points', async () => {
    const r = await read('points', { plan: PLAN, reply: say('1. SERIOUS: the office loses its sign-out. Keep it.') });
    expect(r.status, r.stderr).toBe(0);
    expect(r.seen).toHaveLength(1);
    expect(r.seen[0]!.prompt).toContain(PLAN);
    expect(r.seen[0]!.kept).toEqual([PLAN]);
    expect(r.stdout).toMatch(/^READ: gpt-6\.3-astra read .*PLAN\.md$/m);
    expect(r.stdout).toContain('1. SERIOUS: the office loses its sign-out. Keep it.');
    expect(Bun.spawnSync(['git', 'status', '--porcelain'], { cwd: r.repo, timeout: 30_000 }).stdout.toString()).toBe('?? PLAN.md\n');
    expect(fs.readFileSync(path.join(r.home, '.gstack', 'security', 'egress.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
  }, 60_000);

  for (const [name, plan] of [['missing', undefined], ['empty', ' \n']] as const) test(`refuses a plan file that is ${name}, and sends nothing`, async () => {
    const r = await read(name, { plan });
    expect(r.status).toBe(3);
    expect(r.stderr).toContain('PLAN_MISSING');
    expect(r.seen).toEqual([]);
  }, 60_000);

  for (const [name, env, why] of [
    ['offline', { GSTACK_OFFLINE: '1' }, 'GSTACK_OFFLINE=1'],
    ['off', { CODEX_MODE: 'disabled' }, 'your settings turn off'],
    ['no-key', { OPENAI_API_KEY: '' }, 'no model from another family is set up here'],
  ] as const) test(`${name}: nothing is sent, and it says why and goes on`, async () => {
    const r = await read(name, { plan: PLAN, env });
    expect(r.status, r.stderr).toBe(0);
    expect(r.seen).toEqual([]);
    expect(r.stdout).toContain('READ: no other model read this plan: ');
    expect(r.stdout).toContain(why);
  }, 60_000);

  test('a failed call says so and goes on, never as a read', async () => {
    const r = await read('failed', { plan: PLAN, reply: () => Response.json({ error: { message: 'overloaded' } }, { status: 503 }) });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^READ: no other model read this plan: the read by gpt-6\.3-astra failed/);
  }, 60_000);

  test('an author no one can place is refused: it could be its own reader', async () => {
    const r = await read('author', { plan: PLAN, author: 'my-model' });
    expect(r.status).toBe(3);
    expect(r.stderr).toContain('MODEL_FAMILY_CONFLICT');
    expect(r.seen).toEqual([]);
  }, 60_000);
});
