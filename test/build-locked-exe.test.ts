/**
 * scripts/build.sh when Windows will not let Bun replace an .exe that is
 * running or that another program has open ("failed to move executable to
 * ...browse.exe: EPERM"). ./setup stopped there after the checkout had already
 * moved to the new version, so an upgrade kept the old binaries.
 *
 * Value: protects=an .exe in use does not stop the build, a failed build keeps the old .exe, no old .exe piles up;
 * fails_when=build.sh stops at an EPERM on any of its five binaries, loses or never deletes the old file, or names no file;
 * why_new=no other test runs build.sh over an existing output; seam=none
 *
 * The real build.sh runs in a temp tree whose other steps are stubs. The first
 * two cases use a stand-in compiler so every platform covers them; the Windows
 * cases use real Bun and real locks.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const ROOT = path.resolve(import.meta.dir, '..');
const EXE = 'browse/dist/browse.exe';
const ALL = [EXE, 'browse/dist/find-browse.exe', 'design/dist/design.exe', 'make-pdf/dist/pdf.exe', 'bin/gstack-global-discover.exe'];
const onWindows = describe.skipIf(process.platform !== 'win32');

const roots: string[] = [];
const holders: ChildProcess[] = [];
async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  if (child.kill()) await exited;
}
afterEach(async () => {
  for (const child of holders.splice(0)) await stop(child);
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** A tree build.sh can run in. `compile` is the shell body of `bun build`, with the --outfile path in $out. */
function makeTree(compile: string): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-locked-exe-')));
  roots.push(root);
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text, { mode: 0o755 });
  };
  write('scripts/build.sh', fs.readFileSync(path.join(ROOT, 'scripts/build.sh'), 'utf8'));
  write('scripts/write-version-files.sh', '');
  write('browse/scripts/build-node-server.sh', '');
  write('bin/gstack-host-renders.sh', 'gstack_render_hosts_select() { GSTACK_RENDER_HOST_LIST=claude; GSTACK_RENDER_HOST_REASON=test; }\n');
  write('fake-bun', `#!/usr/bin/env bash\n[ "$1" = build ] || exit 0\nout="\${!#}"\nmkdir -p "$(dirname "$out")"\n${compile}\n`);
  for (const exe of ALL) write(exe, 'old');
  return root;
}

function build(root: string, env: Record<string, string> = {}) {
  const r = spawnSync('bash', ['scripts/build.sh'], {
    cwd: root, encoding: 'utf8', timeout: 90_000, env: { ...process.env, BUN_CMD: `${root.replaceAll('\\', '/')}/fake-bun`, ...env },
  });
  return { status: r.status, output: r.stdout + r.stderr };
}

const read = (root: string, rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');
const leftovers = (root: string) => {
  const dir = path.join(root, '.gstack');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.includes('.exe.old.')) : [];
};
const finished = (root: string) => fs.existsSync(path.join(root, 'browse/dist/.build-complete'));

const REFUSE = 'echo "failed to move executable to $out.exe: EPERM" >&2; exit 1';
const WRITE = 'printf new > "$out"; printf new > "$out.exe"';

describe('build.sh over an .exe Bun cannot replace', () => {
  test('moves each old file aside, compiles again and leaves nothing behind', () => {
    const root = makeTree(`if [ -e "$out.exe" ]; then ${REFUSE}; fi\n${WRITE}`);
    const r = build(root);
    expect(r.status, r.output).toBe(0);
    expect(ALL.map(exe => read(root, exe))).toEqual(ALL.map(() => 'new'));
    expect(leftovers(root)).toEqual([]);
    expect(finished(root)).toBe(true);
  }, 120_000);

  test('puts the old file back and fails when the second compile fails too', () => {
    const root = makeTree(REFUSE);
    const r = build(root);
    expect(r.status, r.output).not.toBe(0);
    expect(ALL.map(exe => read(root, exe))).toEqual(ALL.map(() => 'old'));
    expect(leftovers(root)).toEqual([]);
    expect(finished(root)).toBe(false);
  }, 120_000);
});

onWindows('build.sh on Windows with real Bun and real locks', () => {
  // Only browse goes through the real compiler; each real .exe is over 100 MB.
  const REAL = `case "$out" in browse/dist/browse) exec "${process.execPath.replaceAll('\\', '/')}" "$@" ;; esac\n${WRITE}`;

  function buildVersion(root: string, name: string, env?: Record<string, string>) {
    fs.mkdirSync(path.join(root, 'browse/src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'browse/src/cli.ts'), `console.log("${name}"); if (process.argv[2] === "wait") await Bun.sleep(300_000);\n`);
    return build(root, env);
  }

  function makeRealTree(): string {
    const root = makeTree(REAL);
    fs.rmSync(path.join(root, EXE));
    const first = buildVersion(root, 'v1');
    expect(first.status, first.output).toBe(0);
    return root;
  }

  async function hold(command: string, args: string[], env = process.env): Promise<ChildProcess> {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true, env });
    holders.push(child);
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once('data', () => resolve());
      child.once('error', reject);
      child.once('exit', code => reject(new Error(`holder exited early (${code})`)));
    });
    return child;
  }

  const version = (root: string) => spawnSync(path.join(root, EXE), [], { encoding: 'utf8', timeout: 30_000 }).stdout.trim();

  test('a running browse.exe is replaced, keeps running, and is deleted only after it exits', async () => {
    const root = makeRealTree();
    const running: ChildProcess[] = [];
    // Two updates while a program from each earlier version is still up.
    for (const next of ['v2', 'v3']) {
      running.push(await hold(path.join(root, EXE), ['wait']));
      const r = buildVersion(root, next);
      expect(r.status, r.output).toBe(0);
      expect(version(root)).toBe(next);
      expect(running.map(child => child.exitCode)).toEqual(running.map(() => null));
      // Git Bash's rm moves a running .exe to the Recycle Bin for good, so build.sh must leave it here.
      expect(leftovers(root)).toHaveLength(running.length);
    }
    for (const child of running) await stop(child);
    // A virus scan can hold a file a little longer than its program did; a later build then deletes it.
    for (let i = 0; i < 5 && leftovers(root).length > 0; i++) expect(build(root).status).toBe(0);
    expect(leftovers(root)).toEqual([]);
  }, 120_000);

  /** Opens the file the way an antivirus scan does, so that it cannot even be renamed, until a file named scan-over appears. */
  const holdAsScan = (root: string) => hold('powershell.exe', ['-NoProfile', '-Command',
    "$f = [IO.File]::Open($env:HELD, 'Open', 'Read', 'Read'); 'held'; for ($i = 0; $i -lt 4000 -and !(Test-Path $env:OVER); $i++) { Start-Sleep -Milliseconds 50 }",
  ], { ...process.env, HELD: path.join(root, EXE), OVER: path.join(root, 'scan-over') });

  test('a file that cannot be renamed at first is replaced once it can', async () => {
    const root = makeRealTree();
    await holdAsScan(root);
    // The scan ends when build.sh first waits to try again, not after a fixed time, so a slow machine tests the same thing.
    fs.writeFileSync(path.join(root, 'end-scan.sh'), 'sleep() { : > scan-over; command sleep "$@"; }\n');
    const r = buildVersion(root, 'v2', { BASH_ENV: `${root.replaceAll('\\', '/')}/end-scan.sh` });
    expect(r.status, r.output).toBe(0);
    expect(version(root)).toBe('v2');
  }, 120_000);

  test('a file that stays impossible to rename is kept, and the error names it', async () => {
    const root = makeRealTree();
    await holdAsScan(root);
    const r = buildVersion(root, 'v2');
    expect(r.status, r.output).not.toBe(0);
    expect(r.output).toContain('browse/dist/browse.exe');
    expect(r.output).toContain('docs/troubleshooting.md#windows-exe-in-use');
    expect(version(root)).toBe('v1');
    expect(finished(root)).toBe(false);
  }, 120_000);
});
