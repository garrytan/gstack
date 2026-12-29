/** What a person sees while the browser takes long to start, and how soon they hear that it won't. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const CLI = path.resolve(import.meta.dir, '../src/cli.ts');
let scratch: string;
beforeEach(() => { scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'slow-start-'))); });
afterEach(() => {
  try { process.kill(JSON.parse(fs.readFileSync(path.join(scratch, 'browse.json'), 'utf-8')).pid, 'SIGKILL'); } catch {}
  fs.rmSync(scratch, { recursive: true, force: true });
});

async function firstCommand(daemon: string) {
  const stub = path.join(scratch, 'stub-server.ts');
  fs.writeFileSync(stub, `import * as fs from 'node:fs';\nimport * as path from 'node:path';\n${daemon}`);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !/^(BROWSE_|GSTACK_)/.test(key)) env[key] = value;
  const started = Date.now();
  const cli = Bun.spawn([process.execPath, CLI, 'text'], { cwd: scratch, stdout: 'pipe', stderr: 'pipe', timeout: 40_000,
    env: { ...env, HOME: scratch, GSTACK_HOME: path.join(scratch, '.gstack'), BROWSE_STATE_FILE: path.join(scratch, 'browse.json'), BROWSE_PARENT_PID: '0', BROWSE_START_TIMEOUT: '30000', BROWSE_SERVER_SCRIPT: stub } });
  const [code, stdout, stderr] = await Promise.all([cli.exited, new Response(cli.stdout).text(), new Response(cli.stderr).text()]);
  return { code, stdout, stderr, ms: Date.now() - started };
}

test.skipIf(process.platform === 'win32')('a browser that could not start says so at once, not when the wait is over', async () => {
  const r = await firstCommand(`
    fs.writeFileSync(path.join(path.dirname(process.env.BROWSE_STATE_FILE!), 'browse-startup-error.log'), 'no browser on this computer');
    process.exit(1);`);
  expect(r.code).toBe(1);
  expect(r.stderr).toContain('no browser on this computer');
  expect(r.ms).toBeLessThan(15_000);
}, 45_000);

test.skipIf(process.platform === 'win32')('a slow start says that browse is still waiting, then the command runs', async () => {
  const r = await firstCommand(`
    await Bun.sleep(11_000);
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req) =>
      new URL(req.url).pathname === '/health' ? Response.json({ status: 'healthy' }) : new Response('page text') });
    fs.writeFileSync(process.env.BROWSE_STATE_FILE!, JSON.stringify({ pid: process.pid, port: server.port, token: 't', mode: 'launched' }));
    setTimeout(() => server.stop(true), 20_000);`);
  expect(r.code, r.stderr).toBe(0);
  expect(r.stdout).toContain('page text');
  expect(r.stderr).toContain('Still starting');
}, 45_000);
