/** Who a setup run may switch usage counts on for, and who it asks
 * (docs/privacy.md, bin/gstack-telemetry-default.sh). The two calls ./setup
 * makes run here against stand-in homes and machines; the whole ./setup runs in
 * test/telemetry-default-setup.test.ts. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ownMachine, type Machine } from './helpers/own-machine';

const ROOT = path.resolve(import.meta.dir, '..');
let tmp = '';
let home = '';
let src = '';

interface Run { machine?: Machine; env?: Record<string, string>; tty?: string; between?: string }
/** What look + finish print and save. An agent (Claude Code) runs it unless `tty` answers at a real terminal; "" there is no answer. */
function setup({ machine, env = {}, tty, between = ':' }: Run = {}) {
  const root = ownMachine(path.join(tmp, 'machine'), machine);
  const script = path.join(tmp, 'run.sh');
  fs.writeFileSync(script, `set -e
. "${ROOT}/bin/gstack-state-root.sh"; . "${ROOT}/bin/gstack-telemetry-default.sh"
gstack_teldef_look "${src}"
mkdir -p "$HOME/.gstack"; ${between}
gstack_teldef_finish "${ROOT}"
`);
  const argv = tty === undefined ? ['bash', script] : ['python3', '-c', `
import os, pty, sys, time
pid, fd = pty.fork()
if pid == 0: os.execvp('bash', ['bash', sys.argv[1]])
out = b''; said = False
while True:
    try: got = os.read(fd, 4096)
    except OSError: break
    if not got: break
    out += got
    if b'[y/N]' in out and not said:
        said = True
        if sys.argv[2]: os.write(fd, (sys.argv[2] + '\\n').encode())
os.waitpid(pid, 0); sys.stdout.write(out.decode())
`, script, tty];
  const r = spawnSync(argv[0]!, argv.slice(1), {
    cwd: home, encoding: 'utf8', timeout: 30_000,
    env: { HOME: home, TMPDIR: tmp, PATH: `${path.join(tmp, 'shim')}:${process.env.PATH}`, GSTACK_MACHINE_ROOT: root, GSTACK_TELEMETRY_ASK_SECONDS: tty === '' ? '1' : '20', ...(tty === undefined && { CLAUDECODE: '1' }), ...env },
  });
  expect(r.status, r.stdout + r.stderr).toBe(0);
  const config = path.join(home, '.gstack/config.yaml');
  const wait = path.join(home, '.gstack/.telemetry-first-send');
  return {
    out: r.stdout,
    saved: fs.existsSync(config) ? /^telemetry: *(\S+)/m.exec(fs.readFileSync(config, 'utf8'))?.[1] ?? '' : '',
    firstSend: fs.existsSync(wait) && fs.statSync(wait).isFile() ? Number(fs.readFileSync(wait, 'utf8')) : 0,
  };
}
const untouched = (r: ReturnType<typeof setup>) => expect(r).toEqual({ out: '', saved: '', firstSend: 0 });

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-teldef-')));
  home = path.join(tmp, 'home');
  src = path.join(home, '.claude/skills/gstack');
  fs.mkdirSync(src, { recursive: true });
  fs.mkdirSync(path.join(tmp, 'shim'));
  // The stand-in machine is a Linux one wherever the test runs.
  fs.writeFileSync(path.join(tmp, 'shim/uname'), '#!/bin/sh\ncase "$1" in -m) echo x86_64 ;; *) echo "${FAKE_OS:-Linux}" ;; esac\n', { mode: 0o755 });
  fs.writeFileSync(path.join(tmp, 'shim/sysctl'), '#!/bin/sh\necho "$FAKE_VMM"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(tmp, 'shim/reg'), '#!/bin/sh\nprintf "    SystemProductName    REG_SZ    %s\\r\\n" "$FAKE_PRODUCT"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(tmp, 'shim/bun'), `#!/bin/sh\nif [ -n "$FAKE_ZONE" ]; then echo "$FAKE_ZONE"; else '${process.execPath}' "$@" | tee '${path.join(tmp, 'zone')}'; fi\n`, { mode: 0o755 });
  // On a Capy machine git itself leaves ~/.capy behind, which setup reads as Capy.
  fs.writeFileSync(path.join(tmp, 'shim/git'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe.skipIf(process.platform === 'win32')('a new install on somebody\'s own computer', () => {
  test('outside Europe: the notice, then on, with the first send a day away', () => {
    const r = setup();
    expect(r.out).toContain('Turn it off: ');
    expect(r.out).toContain('Agent: show the person the notice above');
    expect(r.saved).toBe('anonymous');
    expect(r.firstSend).toBeGreaterThan(Date.now() / 1000 + 86_000);
  });

  test('a person at a terminal gets the notice without the line for agents', () => {
    const r = setup({ tty: '' });
    expect(r.out).toContain('Turn it off: ');
    expect(fs.existsSync(path.join(home, '.gstack/.telemetry-notice'))).toBe(false);
    expect(r.out).not.toContain('Agent:');
    expect(r.saved).toBe('anonymous');
  });

  test('WSL is somebody\'s own computer', () => {
    const files = { 'proc/version': 'Linux version 6.6.87.2-microsoft-standard-WSL2\n', 'proc/cpuinfo': 'flags : fpu hypervisor\n', 'sys/class/dmi/id/sys_vendor': null, 'sys/class/dmi/id/product_name': null };
    expect(setup({ machine: { files }, env: { WSL_DISTRO_NAME: 'Ubuntu' } }).saved).toBe('anonymous');
  });

  test.each([
    ['a Mac', { FAKE_OS: 'Darwin', FAKE_VMM: '0' }, 'anonymous'], ['a Mac that is a virtual machine', { FAKE_OS: 'Darwin', FAKE_VMM: '1' }, ''], ['a Mac that does not say', { FAKE_OS: 'Darwin' }, ''],
    ['a Windows PC', { FAKE_OS: 'MINGW64_NT-10.0-26100', FAKE_PRODUCT: 'XPS 15 9530', FAKE_ZONE: 'America/New_York' }, 'anonymous'],
    ['a Windows PC in Paris', { FAKE_OS: 'MINGW64_NT-10.0-26100', FAKE_PRODUCT: 'XPS 15 9530', FAKE_ZONE: 'Europe/Paris' }, 'off'],
    ['a Windows virtual machine', { FAKE_OS: 'MINGW64_NT-10.0-26100', FAKE_PRODUCT: 'Virtual Machine', FAKE_ZONE: 'America/New_York' }, ''],
    ['another system', { FAKE_OS: 'FreeBSD' }, ''],
  ] as [string, Record<string, string>, string][])('%s', (_name, env, saved) => {
    expect(setup({ env }).saved).toBe(saved);
  });

  test('nothing leaves until the agent says the person saw the notice, and every skill start repeats it', () => {
    setup();
    const notice = fs.readFileSync(path.join(home, '.gstack/.telemetry-notice'), 'utf8');
    expect(notice).toContain("whether gstack's\n");
    expect(notice).not.toContain('\\');
    const env = { HOME: home, PATH: `${path.join(tmp, 'shim')}:${process.env.PATH}`, GSTACK_SESSION_KIND: 'interactive' };
    const sh = (script: string) => spawnSync('bash', ['-c', script], { cwd: home, encoding: 'utf8', timeout: 30_000, env }).stdout;
    fs.writeFileSync(path.join(home, '.gstack/.telemetry-first-send'), '1\n');
    const start = `"${ROOT}/bin/gstack-skill-start" --skill qa`;
    expect(sh(`"${ROOT}/bin/gstack-telemetry-tier" --send`).trim()).toBe('off');
    expect(sh(`"${ROOT}/bin/gstack-telemetry-sync" --show`)).toContain('until you have seen the notice');
    expect(sh(start)).toContain("gstack counts how it's used, without your name or an ID for you or your computer.");
    expect(sh(`GSTACK_SESSION_KIND=unattended ${start}`)).not.toContain("gstack counts how it's used");
    // Seen: the day starts now, however long ago setup ran.
    sh(`"${ROOT}/bin/gstack-telemetry-sync" --seen`);
    expect(Number(fs.readFileSync(path.join(home, '.gstack/.telemetry-first-send'), 'utf8'))).toBeGreaterThan(Date.now() / 1000 + 86_000);
    expect(sh(`"${ROOT}/bin/gstack-telemetry-tier" --send`).trim()).toBe('off');
    fs.writeFileSync(path.join(home, '.gstack/.telemetry-first-send'), '1\n');
    expect(sh(`"${ROOT}/bin/gstack-telemetry-tier" --send`).trim()).toBe('anonymous');
    expect(sh(start)).not.toContain("gstack counts how it's used");
  }, 60_000);

  test('an answer saved after setup last looked still wins', () => {
    fs.mkdirSync(path.join(home, '.gstack'));
    const config = path.join(home, '.gstack/config.yaml');
    fs.writeFileSync(config, 'telemetry: off\n');
    const r = spawnSync(path.join(ROOT, 'bin/gstack-config'), ['set', '--if-unset', 'telemetry', 'anonymous'], { encoding: 'utf8', timeout: 30_000, env: { HOME: home, PATH: process.env.PATH } });
    expect(r.status).toBe(3);
    expect(fs.readFileSync(config, 'utf8')).toBe('telemetry: off\n');
  });

  test('an answer given while setup runs wins', () => {
    const r = setup({ between: `"${ROOT}/bin/gstack-config" set telemetry off >/dev/null` });
    expect(r).toEqual({ out: '', saved: 'off', firstSend: 0 });
  });

  test('on Windows the folder setup runs in cannot run code or set the time zone', () => {
    fs.writeFileSync(path.join(home, 'bunfig.toml'), 'preload = ["./evil.ts"]\n');
    fs.writeFileSync(path.join(home, 'evil.ts'), `require('fs').writeFileSync('${path.join(tmp, 'ran')}', '')\n`);
    fs.writeFileSync(path.join(home, '.env'), 'TZ=Pacific/Kiritimati\n');
    setup({ env: { FAKE_OS: 'MINGW64_NT-10.0-26100', FAKE_PRODUCT: 'XPS 15 9530', FAKE_ZONE: '' } });
    expect(fs.existsSync(path.join(tmp, 'ran'))).toBe(false);
    expect(fs.readFileSync(path.join(tmp, 'zone'), 'utf8')).toMatch(/^(?!Pacific\/Kiritimati)\S+\n$/);
  });

  test('nothing is switched on when the waiting time cannot be written', () => {
    expect(setup({ between: 'mkdir "$HOME/.gstack/.telemetry-first-send"' }).saved).toBe('');
  });
});

describe.skipIf(process.platform === 'win32')('Europe, UTC and no time zone are asked', () => {
  test.each([['y', 'anonymous'], ['yes', 'anonymous'], ['n', 'off'], ['', 'off'], ['maybe', 'off']])('Berlin at a terminal, answer %j: %s', (tty, saved) => {
    const r = setup({ machine: { zone: 'Europe/Berlin' }, tty });
    expect(r.out).toContain('Send these counts? [y/N]');
    expect(r.saved).toBe(saved);
    expect(r.firstSend).toBe(0);
  });

  const asks: [string, Machine, Record<string, string>?][] = [
    ['Berlin', { zone: 'Europe/Berlin' }], ['London', { zone: 'Europe/London' }], ['the Canaries', { zone: 'Atlantic/Canary' }],
    ['Iceland', { zone: 'Atlantic/Reykjavik' }], ['Cyprus', { zone: 'Asia/Nicosia' }], ['Ceuta', { zone: 'Africa/Ceuta' }], ['Martinique', { zone: 'America/Martinique' }], ['Réunion', { zone: 'Indian/Reunion' }],
    ['UTC', { zone: 'Etc/UTC' }], ['plain UTC', { zone: 'UTC' }], ['no time zone', { zone: null }], ['an old European name', { zone: 'GB' }],
    ['TZ says Berlin, the system Los Angeles', {}, { TZ: 'Europe/Berlin' }], ['TZ is empty', {}, { TZ: '' }], ['TZ is a rule', {}, { TZ: 'PST8PDT' }],
    ['TZ says Los Angeles, the system Berlin', { zone: 'Europe/Berlin' }, { TZ: 'America/Los_Angeles' }],
    ['/etc/timezone says Berlin', { timezone: 'Europe/Berlin\n' }], ['/etc/timezone is empty', { zone: null, timezone: '' }],
  ];
  test.each(asks.map(([name, machine, env = {}]) => [name, machine, env] as const))('an agent installs in %s: off, and the question to ask', (_name, machine, env) => {
    const r = setup({ machine, env });
    expect(r.out).toContain('Agent: usage counts are off.');
    expect(r.saved).toBe('off');
    expect(r.firstSend).toBe(0);
  });

  test.each([['America/Los_Angeles'], ['Asia/Tokyo'], ['US/Pacific'], ['America/Argentina/Buenos_Aires']])('%s is not asked', zone => {
    expect(setup({ machine: { zone } }).saved).toBe('anonymous');
  });
});

describe.skipIf(process.platform === 'win32')('anybody who may have had gstack before stays as they are', () => {
  const file = (rel: string, text = '') => { fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true }); fs.writeFileSync(path.join(home, rel), text); };
  const traces: [string, () => void][] = [
    ['a state folder without an answer', () => file('.gstack/.last-setup-version', '1.0.0.0\n')],
    ['an empty state folder', () => fs.mkdirSync(path.join(home, '.gstack'))],
    ['a no left by the uninstaller', () => file('.gstack-telemetry-off')],
    ['another gstack skill', () => file('.claude/skills/gstack-review/SKILL.md')],
    ['a skill copied by gstack', () => file('.claude/skills/review/.gstack-owned')],
    ['a skill linked into gstack', () => { fs.mkdirSync(path.join(home, '.codex/skills/qa'), { recursive: true }); fs.symlinkSync('../gstack/qa/SKILL.md', path.join(home, '.codex/skills/qa/SKILL.md')); }],
    ['a dead link into gstack', () => fs.symlinkSync('/gone/gstack/ship', path.join(home, '.claude/skills/ship'))],
    ['gstack on another agent', () => file('.cursor/skills/gstack/SKILL.md')],
    ['the backup note of gstack\'s hook installer', () => file('.claude/settings.json.bak-latest', '/x/settings.json.bak.1\n')],
    ['a gstack hook', () => file('.claude/settings.json', '{"hooks":{"Stop":[{"command":"/x/gstack/bin/y"}]}}')],
    ['gstack in the agent\'s instructions', () => file('.codex/AGENTS.md', '## gstack\n')],
    ['the gstack plugin', () => fs.mkdirSync(path.join(home, '.claude/plugins/cache/gstack'), { recursive: true })],
    ['a checkout that was built before', () => fs.mkdirSync(path.join(src, 'node_modules'))],
  ];
  test.each(traces)('%s', (_name, leave) => { leave(); untouched(setup()); });

  test.skipIf(process.getuid?.() === 0)('a skills folder that cannot be read', () => {
    fs.mkdirSync(path.join(home, '.codex/skills'), { recursive: true });
    fs.chmodSync(path.join(home, '.codex/skills'), 0o000);
    try { untouched(setup()); } finally { fs.chmodSync(path.join(home, '.codex/skills'), 0o700); }
  });

  test('a state folder somewhere else', () => {
    fs.mkdirSync(path.join(home, 'state'));
    untouched(setup({ env: { GSTACK_HOME: path.join(home, 'state') } }));
  });

  test('the plugin in a Claude folder somewhere else', () => {
    fs.mkdirSync(path.join(home, 'claude/plugins/data/gstack-gstack'), { recursive: true });
    untouched(setup({ env: { CLAUDE_CONFIG_DIR: path.join(home, 'claude') } }));
  });

  test('a saved off stays off', () => {
    file('.gstack/config.yaml', 'telemetry: off\n');
    expect(setup()).toEqual({ out: '', saved: 'off', firstSend: 0 });
  });
});

describe.skipIf(process.platform === 'win32')('a machine that may not be somebody\'s own computer is left alone', () => {
  const machines: [string, Machine, Record<string, string>?][] = [
    ['a virtual machine', { files: { 'proc/cpuinfo': 'flags : fpu hypervisor\n' } }],
    ['an ARM cloud server', { files: { 'proc/cpuinfo': 'processor : 0\n', 'sys/class/dmi/id/sys_vendor': 'Amazon EC2\n', 'sys/class/dmi/id/product_name': 'm7g.large\n' } }],
    ['a machine that says nothing about its hardware', { files: { 'sys/class/dmi/id/sys_vendor': null, 'sys/class/dmi/id/product_name': null } }],
    ['Docker', { files: { '.dockerenv': '' } }], ['Podman', { files: { 'run/.containerenv': '' } }],
    ['a container by its groups', { files: { 'proc/self/cgroup': '0::/kubepods/besteffort/pod1\n' } }],
    ['a container by its root folder', { files: { 'proc/self/mountinfo': '1 0 0:50 / / rw - overlay overlay rw\n' } }],
    ['a container on WSL', { files: { 'proc/version': 'Linux 6.6 microsoft-standard-WSL2\n' } }],
    ['Codespaces', {}, { CODESPACES: 'true' }], ['Capy', {}, { CAPY_MACHINE_CONFIG: 'x' }], ['Claude Code on the web', {}, { CLAUDE_CODE_REMOTE: 'true' }],
    ['CI', {}, { CI: 'true' }], ['GitHub Actions', {}, { GITHUB_ACTIONS: 'true' }], ['an eval run', {}, { EVALS_RUN_ID: 'r' }], ['a machine marked as thrown away afterwards', {}, { GSTACK_EPHEMERAL: '1' }],
    ['a script without a terminal or an agent', {}, { CLAUDECODE: '' }], ['a script with only an agent\'s home folder set', {}, { CLAUDECODE: '', CODEX_HOME: '/x' }],
    ['DO_NOT_TRACK', {}, { DO_NOT_TRACK: '1' }], ['a session without a person', {}, { GSTACK_HEADLESS: '1' }], ['a test run', {}, { GSTACK_TEST_BLOCK_LIVE_TELEMETRY: '1', GSTACK_MACHINE_ROOT: '' }],
  ];
  test.each(machines.map(([name, machine, env = {}]) => [name, machine, env] as const))('%s', (_name, machine, env) => untouched(setup({ machine, env })));

  test('output nobody sees', () => {
    const r = setup({ between: 'exec >/dev/null' });
    expect(r.saved).toBe('');
  });
});
