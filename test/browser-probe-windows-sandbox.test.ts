/**
 * On Windows browse starts Chromium with its sandbox, and without it only when a
 * sandboxed page crashes (browse/src/chromium-sandbox.ts). The three checks that
 * tell a person "the browser works" (setup, gstack-browser-ensure,
 * gstack-doctor --check) must answer the same way.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO = path.resolve(import.meta.dir, '..');
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'probe-win-')));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));
const launches = path.join(base, 'launches');
const preload = path.join(base, 'windows.cjs').replace(/\\/g, '/');
fs.writeFileSync(preload, 'Object.defineProperty(process, "platform", { value: "win32" });\n');
fs.mkdirSync(path.join(base, 'node_modules/playwright'), { recursive: true });
fs.writeFileSync(path.join(base, 'node_modules/playwright/index.js'), `
const fail = (o) => {
  if (process.env.MODE === 'broken') throw new Error(o.chromiumSandbox ? 'page.setContent: Target crashed (first)' : 'second');
  if (process.env.MODE === 'crashes' && o.chromiumSandbox) throw new Error('page.setContent: Target crashed');
  if (process.env.MODE === 'hangs' && o.chromiumSandbox) throw Object.assign(new Error('Timeout 30000ms exceeded.'), { name: 'TimeoutError' });
};
let text;
module.exports.chromium = { launch: async (o) => {
  require('fs').appendFileSync(${JSON.stringify(launches)}, o.chromiumSandbox + ' ');
  return { version: () => '159.0.1', close: async () => {}, newPage: async () => ({
    setContent: async () => fail(o), title: async () => 'gstack smoke test', textContent: async () => 'ok' }) };
} };
`);

/** The JavaScript a probe hands to node, taken from the script that ships. */
function probe(file: string, start: string): string {
  const line = fs.readFileSync(path.join(REPO, file), 'utf8').split('\n').find((l) => l.trimStart().startsWith(start))!;
  return line.trimStart().slice(start.length, -1);
}

const PROBES = { setup: probe('setup', "probe_js='"), 'gstack-browser-ensure': probe('bin/gstack-browser-ensure', "PROBE='"), 'gstack-doctor': probe('bin/gstack-doctor-check.sh', "script='") };

for (const [name, script] of Object.entries(PROBES)) describe(`${name} on Windows`, () => {
  const run = (MODE: string, extra: Record<string, string> = {}) => {
    fs.rmSync(launches, { force: true });
    const r = spawnSync('node', ['-r', preload, '-e', script], { cwd: base, encoding: 'utf8', timeout: 30_000,
      env: { ...process.env, CI: '', CONTAINER: '', GSTACK_CHROMIUM_NO_SANDBOX: '', NODE_OPTIONS: '', MODE, ...extra } });
    return { ok: r.status === 0, err: r.stderr, sandbox: fs.readFileSync(launches, 'utf8').trim() };
  };
  // Root and Docker never get a sandbox, so there is nothing to tell apart there.
  const noSandboxHere = process.getuid?.() === 0 || fs.existsSync('/.dockerenv');

  test.skipIf(noSandboxHere)('tries the browser the way browse will start it', () => {
    expect(run('works')).toEqual({ ok: true, err: expect.any(String), sandbox: 'true' });
    expect(run('works', { GSTACK_CHROMIUM_NO_SANDBOX: '1' }).sandbox).toBe('false');
  });

  test.skipIf(noSandboxHere)('a sandbox that crashes is not a broken browser: browse then runs without it', () => {
    expect(run('crashes')).toEqual({ ok: true, err: expect.any(String), sandbox: 'true false' });
  });

  test.skipIf(noSandboxHere)('a sandbox that hangs is a failure, because browse fails too', () => {
    const r = run('hangs');
    expect(r).toMatchObject({ ok: false, sandbox: 'true' });
    expect(r.err).toContain('Timeout 30000ms exceeded');
  });

  test.skipIf(noSandboxHere)('a browser that never works reports its first error', () => {
    const r = run('broken');
    expect(r.ok).toBe(false);
    expect(r.err).toContain('Target crashed (first)');
  });
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0 || fs.existsSync('/.dockerenv'))('gstack-browser-ensure says how to check a sandbox that hangs, and installs nothing', () => {
  const root = path.join(base, 'gstack');
  for (const f of ['gstack-browser-ensure', 'gstack-lock.sh']) {
    fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
    fs.copyFileSync(path.join(REPO, 'bin', f), path.join(root, 'bin', f));
  }
  fs.cpSync(path.join(base, 'node_modules'), path.join(root, 'node_modules'), { recursive: true });
  const r = spawnSync('bash', [path.join(root, 'bin/gstack-browser-ensure')], { encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, HOME: base, CI: '', CONTAINER: '', GSTACK_CHROMIUM_NO_SANDBOX: '', GSTACK_CHROMIUM_PATH: '', NODE_OPTIONS: `-r ${preload}`, MODE: 'hangs' } });
  expect(r.status).toBe(1);
  expect(r.stdout + r.stderr).toMatch(/fix: .*security software.*GSTACK_CHROMIUM_NO_SANDBOX=1/);
  expect(r.stdout + r.stderr).not.toContain('installing');
});
