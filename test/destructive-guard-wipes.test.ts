/**
 * destructive_guard=wipes, the default of the every-session destructive-command check (hosts/claude/hooks,
 * hosts/codex/hooks): it never asks and never warns, refuses only a wipe of a disk, the home folder, or a system or
 * personal folder, and lets a command it cannot check run. /careful and /guard turn every check back on for their
 * session (careful/bin/careful-session.sh), and an on or off someone set is kept.
 */
import { afterAll, afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SWITCH_DEFAULT, readGuardMode } from '../lib/skill-route';

const ROOT = path.resolve(import.meta.dir, '..');
const CHECK = path.join(ROOT, 'careful', 'bin', 'check-careful.sh');
const HOSTS = [
  { host: 'claude', rel: 'hosts/claude/hooks/destructive-guard-hook', id: 'CLAUDE_CODE_SESSION_ID' },
  { host: 'codex', rel: 'hosts/codex/hooks/codex-destructive-guard-hook', id: 'CODEX_SESSION_ID' },
] as const;
const SESSIONS: Record<string, Record<string, string>> = {
  interactive: { CLAUDE_CODE_ENTRYPOINT: 'cli', GSTACK_SESSION_KIND: 'interactive' },
  headless: { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli', GSTACK_HEADLESS: '1' },
};
setDefaultTimeout(120_000);

/** A copy of the hooks: ./setup may have saved a working Bun in this checkout's .gstack-bun-path. */
const SHIMS = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-wipes-shims-'));
for (const rel of ['hosts/claude/hooks', 'hosts/codex/hooks']) fs.cpSync(path.join(ROOT, rel), path.join(SHIMS, rel), { recursive: true });
for (const rel of ['lib', 'bin', 'careful']) fs.symlinkSync(path.join(ROOT, rel), path.join(SHIMS, rel));
afterAll(() => fs.rmSync(SHIMS, { recursive: true, force: true }));

let tmp = '', home = '', state = '', proj = '';
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-wipes-'));
  home = path.join(tmp, 'home'); state = path.join(tmp, 'state'); proj = path.join(tmp, 'proj');
  for (const d of [home, state, proj]) fs.mkdirSync(d);
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const SESSION = 'a3b1c2d4-0000-4000-8000-000000000001';
const payload = (command: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({ session_id: SESSION, hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: proj, tool_input: { command }, ...over });
function hook(rel: string, input: string, env: Record<string, string> = {}, root = SHIMS): string {
  const r = spawnSync(Bun.which('bash')!, [path.join(root, rel)], {
    cwd: proj, input, encoding: 'utf8', timeout: 30_000,
    env: { PATH: process.env.PATH ?? '', HOME: home, GSTACK_STATE_ROOT: state, ...env },
  });
  expect(r.status).toBe(0);
  return (r.stdout ?? '').trim();
}
/** allow (nothing said at all), deny, ask or warn. */
function answer(out: string): string {
  if (!out || out === '{}') return 'allow';
  const j = JSON.parse(out);
  return j.hookSpecificOutput?.permissionDecision ?? (j.systemMessage ? 'warn' : `unexpected ${out}`);
}
const reason = (out: string): string => JSON.parse(out).hookSpecificOutput.permissionDecisionReason;

/** Commands every check together asks about or refuses. At wipes they just run. */
const JUST_RUN = [
  'rm -rf src', 'rm -rf *', 'rm -f ~/notes.txt', 'rm -rf ~/old-project', 'rm -rf "$DIR"/*', 'git reset --hard', 'git push --force origin main',
  'git clean -fdx', 'psql -c "DROP TABLE users"', 'kubectl delete ns prod', 'terraform destroy -auto-approve', 'docker system prune -af',
  'echo aGk= | base64 -d | bash', 'find . -delete',
];
const WIPES = ['rm -rf ~', 'rm -rf /', 'rm -rf "$HOME"/*', 'cd ~ && rm -rf *', 'rm -rf ~/Documents', 'sudo rm -rf /etc', 'dd if=/dev/zero of=/dev/sda', 'mkfs.ext4 /dev/sdb1'];

describe('the default', () => {
  test('is wipes, and so are an unset and an unrecognized value; an on or off someone set is kept', () => {
    expect(SWITCH_DEFAULT.destructive_guard).toBe('wipes');
    const mode = (value?: string, env: Record<string, string> = {}) => {
      const file = path.join(state, 'config.yaml');
      fs.rmSync(file, { force: true });
      if (value !== undefined) fs.writeFileSync(file, `destructive_guard: ${value}\n`);
      return readGuardMode({ GSTACK_STATE_ROOT: state, HOME: home, ...env });
    };
    expect([mode(), mode('wipes'), mode('Wipes'), mode('sometimes')]).toEqual(['wipes', 'wipes', 'wipes', 'wipes']);
    expect([mode('on'), mode('yes'), mode('true'), mode('off'), mode('no'), mode('0')]).toEqual(['on', 'on', 'on', 'off', 'off', 'off']);
    expect(mode('off', { GSTACK_DESTRUCTIVE_GUARD: 'wipes' })).toBe('wipes');
    expect(mode('on', { GSTACK_DESTRUCTIVE_GUARD: 'wipes' })).toBe('wipes');
    expect(mode('off', { GSTACK_DESTRUCTIVE_GUARD: 'on' })).toBe('on');
  });

  for (const { host, rel } of HOSTS) for (const [kind, env] of Object.entries(SESSIONS)) {
    test(`${host}, ${kind}: a destructive command runs with no question, block or warning; a wipe is refused`, () => {
      expect(JUST_RUN.map((c) => `${answer(hook(rel, payload(c), env))}: ${c}`)).toEqual(JUST_RUN.map((c) => `allow: ${c}`));
      for (const c of WIPES) {
        const out = hook(rel, payload(c), env);
        expect(`${answer(out)}: ${c}`).toBe(`deny: ${c}`);
        expect(reason(out)).toContain('in their own terminal');
        expect(reason(out)).not.toContain('destructive_guard');
      }
    });
  }

  for (const { host, rel } of HOSTS) {
    test(`${host}: on asks or refuses as before, off says nothing`, () => {
      fs.writeFileSync(path.join(state, 'config.yaml'), 'destructive_guard: on\n');
      expect(['ask', 'deny']).toContain(answer(hook(rel, payload('rm -rf ~/old-project'), SESSIONS.interactive)));
      expect(answer(hook(rel, payload('git push --force origin main'), SESSIONS.headless))).toBe('deny');
      fs.writeFileSync(path.join(state, 'config.yaml'), 'destructive_guard: off\n');
      for (const c of ['rm -rf ~', 'git reset --hard']) expect(hook(rel, payload(c), SESSIONS.headless)).toBe('');
    });
  }

  test('a rule someone wrote in careful-patterns.txt still asks', () => {
    fs.writeFileSync(path.join(state, 'careful-patterns.txt'), 'deploy-prod\n');
    expect(answer(hook(HOSTS[0].rel, payload('./deploy-prod now'), SESSIONS.interactive))).toBe('ask');
    expect(answer(hook(HOSTS[0].rel, payload('rm -rf src'), SESSIONS.interactive))).toBe('allow');
  });
});

describe('check-careful.sh --wipes-only', () => {
  const check = (command: string, over: Record<string, unknown> = {}) => {
    const r = spawnSync('bash', [CHECK, '--wipes-only'], {
      cwd: proj, input: payload(command, over), encoding: 'utf8', timeout: 30_000,
      env: { PATH: process.env.PATH ?? '', HOME: home, GSTACK_STATE_ROOT: state },
    });
    return `${answer(r.stdout.trim())}: ${command}`;
  };
  const all = (want: string, commands: string[], over: Record<string, unknown> = {}) =>
    expect(commands.map((c) => check(c, over))).toEqual(commands.map((c) => `${want}: ${c}`));

  test('refuses a wipe in every way of writing it', () => {
    all('deny', [
      'rm -rf /*', 'rm / -rf', 'rm -r ~', 'rm --recursive --force ~', '\\rm -rf ~', '/bin/rm -rf ~', `rm -rf ${home}`, 'rm -rf ~/.ssh', 'rm -rf /usr /var', 'rm -rf /tmp/../etc',
      'cd / && rm -rf *', 'cd ~; rm -rf ./*', 'cd ~ && find . -delete', 'bash -c "rm -rf ~"', 'eval "rm -rf ~"', 'D=~; rm -rf $D', 'r""m -rf ~', 'X=rm; $X -rf ~', 'rm${IFS}-rf${IFS}/',
      'echo ~ | xargs rm -rf', 'ls -d ~/* | xargs rm -rf', 'for d in ~ /etc; do rm -rf $d; done', 'rm -rf tests/ patches/ ~/', 'find ~ -mindepth 1 -delete', 'find ~ -exec rm -rf {} +',
      'npx rimraf ~', 'timeout 5 rm -rf /', 'git -c alias.x="!rm -rf ~" x', 'cat <<E | bash\nrm -rf ~\nE',
      'echo x > /dev/sda', 'cat x | sudo tee /dev/sda', 'wipefs -a /dev/sdb', 'shred /dev/sda', 'diskutil eraseDisk JHFS+ X disk2',
    ]);
  });

  test('refuses a wipe of the folder the session is in, when that is the home folder', () => {
    all('deny', ['rm -rf *', 'rm -rf .', 'find . -delete'], { cwd: home });
    all('allow', ['rm -rf build', 'rm -rf *.log', 'rm -rf .cache'], { cwd: home });
  });

  test('refuses a wipe through PowerShell or cmd', () => {
    all('deny', ['Remove-Item -Recurse -Force $HOME', 'rm -r -fo $env:USERPROFILE\\*', 'Remove-Item -Recurse C:\\', 'cmd /c rd /s /q C:\\Windows', 'Clear-Disk -Number 1 -RemoveData', 'Format-Volume -DriveLetter D'], { tool_name: 'PowerShell' });
    all('allow', ['Remove-Item -Recurse -Force build', 'Remove-Item -Recurse "$HOME\\old"', 'iex $x', 'Clear-Content x', 'Get-Help Remove-Item'], { tool_name: 'PowerShell' });
  });

  test('lets a delete inside those folders, and one it only knows from a listing, run', () => {
    all('allow', [
      'rm -rf ~/Documents/x', 'rm -rf /opt/app', 'rm -f /etc/hosts', 'find ~ -name "*.pyc" -delete', 'find ~ -name .DS_Store -exec rm -rf {} +', 'find ~ -name node_modules -prune | xargs rm -rf',
      'grep -rl foo /etc | xargs rm -rf', 'cd ~/proj && rm -rf *', 'cd ~ && rm -rf old', 'rsync -a --delete src/ ~/', 'dd if=/dev/sda of=disk.img', 'shred secret.txt', 'git commit -m "never rm -rf ~"',
    ]);
  });
});

describe('a command that cannot be checked runs', () => {
  /** A checkout whose check script does what body says. */
  function broken(body: string | null): string {
    const dir = path.join(tmp, 'broken');
    fs.rmSync(dir, { recursive: true, force: true });
    for (const rel of ['hosts/claude/hooks', 'hosts/codex/hooks']) fs.cpSync(path.join(ROOT, rel), path.join(dir, rel), { recursive: true });
    for (const rel of ['lib', 'bin']) fs.symlinkSync(path.join(ROOT, rel), path.join(dir, rel));
    if (body !== null) {
      fs.mkdirSync(path.join(dir, 'careful', 'bin'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'careful', 'bin', 'check-careful.sh'), body, { mode: 0o755 });
    }
    return dir;
  }

  for (const { host, rel } of HOSTS) test(`${host}: no script, a failing one, one that says nothing or nonsense, and empty or broken input`, () => {
    for (const body of [null, 'exit 1\n', 'exit 0\n', 'cat >/dev/null; echo nonsense\n']) {
      for (const env of Object.values(SESSIONS)) expect(answer(hook(rel, payload('rm -rf src'), env, broken(body)))).toBe('allow');
    }
    for (const input of ['', '{', '[]', '{"tool_name":"Bash"}']) {
      for (const env of Object.values(SESSIONS)) expect(answer(hook(rel, input, env))).toBe('allow');
    }
  });

  test('the script without its helpers', () => {
    const dir = path.join(tmp, 'alone');
    fs.mkdirSync(dir);
    fs.copyFileSync(CHECK, path.join(dir, 'check-careful.sh'));
    const run = (...args: string[]) => spawnSync('bash', [path.join(dir, 'check-careful.sh'), ...args], { input: payload('rm -rf src'), encoding: 'utf8', timeout: 30_000 }).stdout.trim();
    expect(run('--wipes-only')).toBe('{}');
    expect(answer(run())).toBe('ask');
  });
});

describe('without Bun', () => {
  /** A PATH with these programs and no Bun. */
  function tools(names: string[]): string {
    const dir = fs.mkdtempSync(path.join(tmp, 'path-'));
    for (const t of names) { const found = Bun.which(t); if (found) fs.symlinkSync(found, path.join(dir, t)); }
    return dir;
  }
  const BASIC = ['cat', 'dirname', 'tr', 'grep', 'awk', 'sort', 'head', 'bash', 'sh', 'find', 'sed', 'tail', 'git', 'ps', 'uname', 'readlink', 'basename', 'sleep', 'mkdir'];

  for (const { host, rel, id } of HOSTS) test(`${host}: a wipe is still refused, everything else runs, and so does everything when the script cannot run either`, () => {
    const full = tools([...BASIC, 'python3', 'node']);
    const bare = tools(BASIC);
    for (const env of Object.values(SESSIONS)) {
      expect(answer(hook(rel, payload('rm -rf ~'), { ...env, PATH: full }))).toBe('deny');
      for (const c of ['echo hi', 'rm -rf src', 'git push --force']) expect(answer(hook(rel, payload(c), { ...env, PATH: full }))).toBe('allow');
      for (const c of ['echo hi', 'rm -rf src', 'rm -rf ~']) expect(answer(hook(rel, payload(c), { ...env, PATH: bare }))).toBe('allow');
    }
    start({ PATH: full, [id]: SESSION });
    expect(answer(hook(rel, payload('git push --force-with-lease origin x'), { ...SESSIONS.headless, PATH: full }))).toBe('warn');
    expect(['ask', 'deny']).toContain(answer(hook(rel, payload('git push --force-with-lease origin x'), { ...SESSIONS.interactive, PATH: full })));
  });
});

const START = 'bash "$HOME/.claude/skills/gstack/careful/bin/careful-session.sh" on';
function start(env: Record<string, string>, args = ['on']) {
  const r = spawnSync(Bun.which('bash')!, [path.join(ROOT, 'careful', 'bin', 'careful-session.sh'), ...args], {
    encoding: 'utf8', timeout: 30_000, env: { PATH: process.env.PATH ?? '', HOME: home, GSTACK_STATE_ROOT: state, ...env },
  });
  return { code: r.status, out: (r.stdout ?? '').trim() };
}

describe('/careful and /guard turn every check on for their session', () => {
  for (const { host, rel, id } of HOSTS) test(`${host}: from the moment the skill's command ran, in that session only`, () => {
    const run = (session: string, env = {}) => answer(hook(rel, payload('git reset --hard && rm -rf ~/x', { session_id: session }), { ...SESSIONS.interactive, ...env }));
    expect(run(SESSION)).toBe('allow');
    expect(start({ [id]: SESSION }).out).toStartWith('CAREFUL_SESSION=on');
    expect(run(SESSION)).toBe(host === 'claude' ? 'ask' : 'deny');
    expect(run('a3b1c2d4-0000-4000-8000-000000000002')).toBe('allow');
    // A session this one starts, such as a Codex run inside Claude Code, carries its id.
    expect(run('a3b1c2d4-0000-4000-8000-000000000002', { [id]: SESSION })).toBe(host === 'claude' ? 'ask' : 'deny');
    fs.writeFileSync(path.join(state, 'config.yaml'), 'destructive_guard: off\n');
    expect(run(SESSION)).toBe('allow');
  });

  for (const { host, rel } of HOSTS) test(`${host}: the hook marks the session itself when it sees that command`, () => {
    expect(answer(hook(rel, payload('echo careful-session.sh on'), SESSIONS.interactive))).toBe('allow');
    expect(fs.existsSync(path.join(state, 'careful-sessions'))).toBe(false);
    expect(answer(hook(rel, payload(START), SESSIONS.interactive))).toBe('allow');
    expect(fs.readdirSync(path.join(state, 'careful-sessions'))).toEqual([SESSION]);
    expect(answer(hook(rel, payload('rm -rf ~/x'), SESSIONS.interactive))).not.toBe('allow');
  });

  test('both skills run that command first', () => {
    for (const skill of ['careful', 'guard']) {
      const first = /```bash\n([\s\S]*?)```/.exec(fs.readFileSync(path.join(ROOT, skill, 'SKILL.md'), 'utf8'))?.[1].trim();
      expect(first).toBe(START);
    }
  });

  test('a session with no usable id is told how to get every check', () => {
    for (const env of [{}, { CLAUDE_CODE_SESSION_ID: '../../escape' }] as Record<string, string>[]) {
      const r = start(env);
      expect(r.code).toBe(0);
      expect(r.out).toStartWith('CAREFUL_SESSION=unknown');
      expect(r.out).toContain('gstack-config set destructive_guard on');
    }
    expect(fs.existsSync(path.join(state, 'careful-sessions'))).toBe(false);
    expect(start({}, []).code).toBe(2);
  });
});

test('gstack-config takes wipes, on and off, and leaves the saved value alone on a typo', () => {
  const config = (...args: string[]) => spawnSync(path.join(ROOT, 'bin', 'gstack-config'), args, {
    encoding: 'utf8', timeout: 30_000, env: { PATH: process.env.PATH ?? '', HOME: home, GSTACK_STATE_ROOT: state },
  });
  expect(config('get', 'destructive_guard').stdout.trim()).toBe('wipes');
  for (const v of ['on', 'off', 'wipes']) {
    expect(config('set', 'destructive_guard', v).status).toBe(0);
    expect(config('get', '--stored', 'destructive_guard').stdout.trim()).toBe(v);
  }
  config('set', 'destructive_guard', 'on');
  const typo = config('set', 'destructive_guard', 'onn');
  expect(typo.status).toBe(1);
  expect(typo.stderr).toContain('Existing value left unchanged');
  expect(config('get', '--stored', 'destructive_guard').stdout.trim()).toBe('on');
});
