/** The CLI reads only a usable port and pid from its state file. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const CLI = path.resolve(import.meta.dir, '../src/cli.ts');
let scratch: string;
let other: ReturnType<typeof Bun.serve>;
let received: string[];

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-state-'));
  received = [];
  other = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async req => {
    received.push(`${new URL(req.url).pathname} ${await req.text()}`);
    return Response.json({ status: 'healthy' });
  } });
});

afterEach(() => {
  other.stop(true);
  try { process.kill(JSON.parse(fs.readFileSync(path.join(scratch, 'browse.json'), 'utf-8')).pid, 'SIGKILL'); } catch {}
  fs.rmSync(scratch, { recursive: true, force: true });
});

const cleanEnv = (extra: Record<string, string>) => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !/^(BROWSE_|GSTACK_)/.test(key)) env[key] = value;
  return { ...env, HOME: scratch, GSTACK_HOME: path.join(scratch, '.gstack'), BROWSE_STATE_FILE: path.join(scratch, 'browse.json'), BROWSE_PARENT_PID: '0', BROWSE_START_TIMEOUT: '8000', ...extra };
};

async function runCli(args: string[], env: Record<string, string>) {
  const cli = Bun.spawn([process.execPath, ...args], { cwd: scratch, env, stdout: 'pipe', stderr: 'pipe' });
  const timer = setTimeout(() => cli.kill('SIGKILL'), 30_000);
  const [code, stdout, stderr] = await Promise.all([cli.exited, new Response(cli.stdout).text(), new Response(cli.stderr).text()]);
  clearTimeout(timer);
  return { code, stdout, stderr };
}

test.skipIf(process.platform === 'win32')("a port that isn't a whole number counts as no daemon, and the command goes to a new one", async () => {
  const stub = path.join(scratch, 'stub-server.ts');
  fs.writeFileSync(path.join(scratch, 'browse.json'), JSON.stringify({ port: String(other.port), pid: 999_999_999, token: 'old', mode: 'launched' }));
  fs.writeFileSync(stub, `
    import * as fs from 'node:fs';
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: req =>
      new URL(req.url).pathname === '/health' ? Response.json({ status: 'healthy' }) : new Response('filled by the local daemon') });
    fs.writeFileSync(process.env.BROWSE_STATE_FILE!, JSON.stringify({ pid: process.pid, port: server.port, token: 't', mode: 'launched' }));
    setTimeout(() => server.stop(true), 20_000);
  `);
  const { code, stdout, stderr } = await runCli([CLI, 'fill', '#name', 'value'], cleanEnv({ BROWSE_SERVER_SCRIPT: stub }));
  expect(received).toEqual([]);
  expect(code, stdout + stderr).toBe(0);
  expect(stdout).toContain('filled by the local daemon');
}, 45_000);

test.skipIf(process.platform === 'win32')("a pid that isn't a positive whole number counts as not running", async () => {
  const record = path.join(scratch, 'signals.jsonl');
  const preload = path.join(scratch, 'record-signals.ts');
  const stub = path.join(scratch, 'stub-server.ts');
  fs.writeFileSync(preload, `
    import * as fs from 'node:fs';
    const kill = process.kill.bind(process);
    process.kill = ((pid, signal) => {
      if (pid === undefined) return kill(pid, signal);
      fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify([pid, signal]) + '\\n');
      return true;
    });
  `);
  fs.writeFileSync(stub, 'throw new Error("no daemon in this test");');
  for (const pid of [-1, 0, '1']) {
    fs.writeFileSync(path.join(scratch, 'browse.json'), JSON.stringify({ port: other.port, pid, token: 'old', mode: 'launched' }));
    await runCli(['--preload', preload, CLI, 'connect', '--force-restart'], cleanEnv({ BROWSE_SERVER_SCRIPT: stub, BROWSE_START_TIMEOUT: '1000' }));
  }
  const signals = fs.existsSync(record) ? fs.readFileSync(record, 'utf-8').trim().split('\n').map(line => JSON.parse(line)) : [];
  expect(signals.filter(([pid]) => typeof pid !== 'number' || pid <= 0)).toEqual([]);
}, 90_000);
