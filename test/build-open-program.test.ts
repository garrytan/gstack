import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runBashScript } from './helpers/bash-script';

// gstack#5732: Windows can't replace a program that is open, so an update
// stopped at the compile while a design board was open. The real parts of
// scripts/build.sh run here with a compiler that fails while the old program
// is in place, as Bun's does.
const ROOT = path.resolve(import.meta.dir, '..');
const build = fs.readFileSync(path.join(ROOT, 'scripts/build.sh'), 'utf8');
const between = (from: string, to: string) => build.slice(build.indexOf(from), build.indexOf(to, build.indexOf(from)) + to.length);
const replaceOpen = between('OLD_PROGRAMS=', '\n}\n');
const compile = build.split('\n').find(l => l.includes('|| replace_open design/src/cli.ts'))!;
const cleanup = between('for old in "$OLD_PROGRAMS"', '\ndone\n');

const tmps: string[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const c of children.splice(0)) { const gone = new Promise(r => c.once('exit', r)); c.kill('SIGKILL'); await gone; }
  for (const t of tmps.splice(0)) fs.rmSync(t, { recursive: true, force: true, maxRetries: 5 });
});

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-open-program-')));
  tmps.push(root);
  fs.mkdirSync(path.join(root, 'design/dist'), { recursive: true });
  return { root, exe: path.join(root, 'design/dist/design.exe'), aside: path.join(root, '.gstack/old-programs') };
}
const run = (root: string, compiler: string, rest = '') => runBashScript(
  ['set -e', `cd "${root.replaceAll('\\', '/')}"`, 'ROOT=$PWD', 'BUN_CMD=compiler', replaceOpen, `compiler() { echo compiling; ${compiler}; }`, compile, rest].join('\n'),
  { timeout: 30_000 });
const compiles = (out: string) => out.split('\n').filter(l => l === 'compiling').length;

describe('scripts/build.sh and a program that is open', () => {
  test('the old program is moved aside and the new one takes its place', () => {
    const { root, exe, aside } = fixture();
    fs.writeFileSync(exe, 'old');
    const r = run(root, '[ ! -f design/dist/design.exe ] && echo new > design/dist/design.exe');
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(exe, 'utf8')).toBe('new\n');
    expect(fs.readdirSync(aside).map(f => fs.readFileSync(path.join(aside, f), 'utf8'))).toEqual(['old']);
  });

  test('a compile that fails for another reason puts the old program back and stops the build', () => {
    const { root, exe, aside } = fixture();
    fs.writeFileSync(exe, 'old');
    const r = run(root, 'return 1', 'echo went-on');
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain('went-on');
    expect(fs.readFileSync(exe, 'utf8')).toBe('old');
    expect(fs.readdirSync(aside)).toEqual([]);
  });

  test('without an old .exe (macOS, Linux, a first install) a failed compile is not tried again', () => {
    const { root } = fixture();
    const r = run(root, 'return 1');
    expect([r.status, compiles(r.stdout)]).toEqual([1, 1]);
  });

  test.skipIf(process.platform === 'darwin')('an old program is deleted once it is closed, and never while it runs', async () => {
    const { root, aside } = fixture();
    fs.mkdirSync(aside, { recursive: true });
    const old = path.join(aside, '1-design.exe');
    fs.copyFileSync(process.execPath, old);
    fs.chmodSync(old, 0o755);
    const child = spawn(old, ['-e', 'console.log("up"); setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'inherit'] });
    children.push(child);
    await new Promise(r => child.stdout!.once('data', r));
    expect(run(root, 'true', cleanup).status).toBe(0);
    expect(fs.existsSync(old)).toBe(true);
    const gone = new Promise(r => child.once('exit', r));
    children.pop();
    child.kill('SIGKILL');
    await gone;
    expect(run(root, 'true', cleanup).status).toBe(0);
    expect(fs.existsSync(old)).toBe(false);
  }, 60_000);
});
