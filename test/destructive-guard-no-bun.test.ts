/**
 * The destructive-command hooks when `bun` is not on PATH (bin/gstack-guard-fallback.sh): find another Bun, else run
 * check-careful.sh from the shell in a session with nobody to answer, else block and say how to fix it. Before this,
 * every shell command in such a session was denied, `echo test` included.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const HOSTS = [
  { host: 'claude', rel: 'hosts/claude/hooks/destructive-guard-hook' },
  { host: 'codex', rel: 'hosts/codex/hooks/codex-destructive-guard-hook' },
] as const;
const TOOLS = ['bash', 'sh', 'cat', 'dirname', 'tr', 'grep', 'awk', 'find', 'sed', 'head', 'tail', 'git', 'ps', 'uname', 'readlink', 'basename', 'sleep'];
const FIX = 'To fix it, whoever runs this session can put Bun on PATH or run ./setup again, or turn this check off with gstack-config set destructive_guard off.';
const blocked = (kind: string) => ({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: `[careful] Destructive-command check failed to start; could not verify this command. Blocked in this ${kind} session because the destructive-command guard is unavailable. ${FIX}`,
  },
});

let tmp = '';
let noBun = '';
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-nobun-'));
  fs.mkdirSync(path.join(tmp, 'home'));
  noBun = toolDir('path', [...TOOLS, 'python3', 'node']);
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function toolDir(name: string, tools: string[]): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  for (const tool of tools) {
    const found = Bun.which(tool);
    if (found) fs.symlinkSync(found, path.join(dir, tool));
  }
  return dir;
}

/** A checkout whose hooks are real copies, so its .gstack-bun-path and check script are this test's own. */
function checkout(check?: string): string {
  const dir = path.join(tmp, 'checkout');
  for (const rel of ['hosts/claude/hooks', 'hosts/codex/hooks']) fs.cpSync(path.join(ROOT, rel), path.join(dir, rel), { recursive: true });
  for (const rel of ['lib', 'bin']) fs.symlinkSync(path.join(ROOT, rel), path.join(dir, rel));
  if (check === undefined) fs.symlinkSync(path.join(ROOT, 'careful'), path.join(dir, 'careful'));
  else {
    fs.mkdirSync(path.join(dir, 'careful', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'careful', 'bin', 'check-careful.sh'), check, { mode: 0o755 });
  }
  return dir;
}

function fakeBun(file: string, body: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!${Bun.which('bash')}\n${body}\n`, { mode: 0o755 });
  return file;
}
const used = () => fs.existsSync(path.join(tmp, 'used')) ? fs.readFileSync(path.join(tmp, 'used'), 'utf8').trim() : '';
const workingBun = (file: string, name: string) =>
  fakeBun(file, `[ "$1" = --version ] || echo ${name} >> '${tmp}/used'\nexec '${process.execPath}' "$@"`);

const payload = (command: string) => JSON.stringify({ session_id: 'x', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });
const HEADLESS = { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli', GSTACK_HEADLESS: '1' };

function hook(rel: string, input: string, env: Record<string, string> = HEADLESS, root = ROOT) {
  const r = spawnSync(Bun.which('bash')!, [path.join(root, rel)], {
    input,
    env: { PATH: noBun, HOME: path.join(tmp, 'home'), ...env },
    encoding: 'utf8',
    timeout: 20_000,
  });
  expect(r.status).toBe(0);
  return (r.stdout ?? '').trim();
}
const parsed = (out: string) => out ? JSON.parse(out) : null;

describe.skipIf(process.platform === 'win32')('destructive-command hooks with no Bun on PATH', () => {
  for (const { host, rel } of HOSTS) {
    const pass = host === 'claude' ? {} : null;

    test(`${host}: headless with no Bun anywhere, echo test runs and rm -rf / is denied`, () => {
      expect(parsed(hook(rel, payload('echo test')))).toEqual(pass);
      const root = parsed(hook(rel, payload('rm -rf /'))).hookSpecificOutput;
      expect(root.permissionDecision).toBe('deny');
      expect(root.permissionDecisionReason).toStartWith('[careful][HIGH] ');
    });

    test(`${host}: with nobody to answer, the shell check decides exactly what the Bun hook decides`, () => {
      const commands = [
        'echo test', 'npm test', 'git status', 'echo "a \\"quoted\\" \\\\ word" && printf \'é\\n\'', 'rm -rf /', 'rm -rf "$HOME"', 'sudo rm -rf /etc',
        'echo ok; rm -rf ~', 'git push --force origin main', 'dd if=/dev/zero of=/dev/sda', 'rm -rf /var/data', 'rm -rf "$UNSET/"', 'psql -c "DROP TABLE users"',
        'psql -c "DELETE FROM users"', 'git push --force origin feature', 'kubectl delete pod x', 'rm${IFS}-rf${IFS}/x', 'rm -rf /tmp/scratch-dir', 'echo "line1\nline2"\nrm -rf /',
      ];
      const withBun = { PATH: `${path.dirname(process.execPath)}:${noBun}` };
      for (const kind of [HEADLESS, { GSTACK_SESSION_KIND: 'unattended' }, { GSTACK_SESSION_KIND: 'spawned' }]) {
        for (const command of kind === HEADLESS ? commands : ['echo test', 'rm -rf /', 'rm -rf /var/data']) {
          const without = parsed(hook(rel, payload(command), kind));
          expect({ command, out: without }).toEqual({ command, out: parsed(hook(rel, payload(command), { ...kind, ...withBun })) });
          expect(JSON.stringify(without)).not.toContain('failed to start');
        }
      }
    }, 60_000);

    test(`${host}: an interactive session with no Bun still asks about every command, and the off switch still prints nothing`, () => {
      for (const command of ['echo test', 'rm -rf /']) {
        const o = parsed(hook(rel, payload(command), { GSTACK_SESSION_KIND: 'interactive' })).hookSpecificOutput;
        expect(o.permissionDecision).toBe(host === 'claude' ? 'ask' : 'deny');
        expect(o.permissionDecisionReason).toStartWith('[careful] Destructive-command check failed to start; could not verify this command. Approve only if you know what it does. ');
        expect(hook(rel, payload(command), { ...HEADLESS, GSTACK_DESTRUCTIVE_GUARD: 'off' })).toBe('');
      }
    });

    test(`${host}: with no Bun and no python3 or node, or without a tool the check needs, every command is blocked and the message says how to fix it`, () => {
      const parser = Bun.which('python3') ? 'python3' : 'node';
      const cases: Array<[string, string[]]> = [['parser', TOOLS]];
      for (const tool of ['cat', 'dirname', 'tr', 'grep', 'awk']) cases.push([tool, [...TOOLS.filter(t => t !== tool), parser]]);
      for (const [missing, tools] of cases) {
        const PATH = toolDir(`without-${missing}`, tools);
        for (const command of ['echo test', 'rm -rf /']) {
          expect({ missing, out: parsed(hook(rel, payload(command), { ...HEADLESS, PATH })) }).toEqual({ missing, out: blocked('headless') });
        }
      }
      expect(parsed(hook(rel, payload('echo test'), { PATH: path.join(tmp, 'without-parser'), GSTACK_SESSION_KIND: 'unattended' }))).toEqual(blocked('unattended'));
    });

    test(`${host}: input the shell check cannot read is blocked`, () => {
      for (const input of ['', ' \n', '{not json', '[]', '7', payload('echo test').slice(0, -1), `\0${payload('echo test')}`, `${payload('echo test')}\0`]) {
        expect({ input, out: parsed(hook(rel, input)) }).toEqual({ input, out: blocked('headless') });
      }
    });

    test(`${host}: a check script that fails, stops early or prints something else never lets the command run`, () => {
      const ask = (reason: string) => `printf '%s\\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"${reason}"}}'`;
      const root = checkout('');
      const script = path.join(root, 'careful', 'bin', 'check-careful.sh');
      const decide = (body: string) => {
        fs.writeFileSync(script, `cat >/dev/null\n${body}\n`);
        return parsed(hook(rel, payload('echo test'), HEADLESS, root));
      };
      for (const body of [
        'exit 0', 'exit 1', 'echo "{}"; exit 1', 'echo "{}"; kill -9 $$', 'printf "{}"', 'echo "{}"; echo "{}"', 'echo hello', `echo '{"decision":"allow"}'`,
        `echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","permissionDecisionReason":"x"}}'`,
        ask(''), ask('   '), ask('a" , "b'), ask('[careful] Hook helpers unavailable (broken install?)'), ask('careful Could not parse the tool payload to check.'),
      ]) {
        expect({ body, out: decide(body) }).toEqual({ body, out: blocked('headless') });
      }
      for (const why of [
        '[careful] The destructive-command check failed on this command (exit 3), so it could not be checked.',
        '[careful] This command writes to more than 64 folders under disk-like names, so it could not be fully checked.',
      ]) {
        const o = decide(ask(`${why} Approve only if you know what it does.`)).hookSpecificOutput;
        expect(o.permissionDecision).toBe('deny');
        expect(o.permissionDecisionReason).toBe(`${why} Blocked in this headless session because the destructive-command guard is unavailable.`);
      }
      fs.rmSync(script);
      expect(parsed(hook(rel, payload('echo test'), HEADLESS, root))).toEqual(blocked('headless'));
    });

    test(`${host}: a check script that hangs is blocked before the host's 10-second limit, when the command would run`, () => {
      const root = checkout('sleep 15\necho "{}"\n');
      const start = Date.now();
      expect(parsed(hook(rel, payload('echo test'), HEADLESS, root))).toEqual(blocked('headless'));
      expect(Date.now() - start).toBeLessThan(9_500);
    }, 20_000);

    test(`${host}: a Bun off PATH is found: the one setup saved, then $BUN_INSTALL/bin, ~/.bun/bin and ~/.local/bin`, () => {
      const root = checkout();
      const home = path.join(tmp, 'home');
      const saved = path.join(root, '.gstack-bun-path');
      const run = (env: Record<string, string> = {}) => {
        fs.rmSync(path.join(tmp, 'used'), { force: true });
        expect(parsed(hook(rel, payload('echo test'), { ...HEADLESS, ...env }, root))).toEqual(pass);
        return used();
      };
      expect(run()).toBe('');
      workingBun(path.join(home, '.local', 'bin', 'bun'), 'local');
      expect(run()).toBe('local');
      workingBun(path.join(home, '.bun', 'bin', 'bun'), 'home');
      expect(run()).toBe('home');
      workingBun(path.join(tmp, 'install', 'bin', 'bun'), 'install');
      expect(run({ BUN_INSTALL: path.join(tmp, 'install') })).toBe('install');
      fs.writeFileSync(saved, `${workingBun(path.join(tmp, 'a b', 'bun'), 'saved')}\n`);
      expect(run({ BUN_INSTALL: path.join(tmp, 'install') })).toBe('saved');
      expect(parsed(hook(rel, payload('rm -rf /'), HEADLESS, root)).hookSpecificOutput.permissionDecision).toBe('deny');
      const interactive = parsed(hook(rel, payload('echo test'), { GSTACK_SESSION_KIND: 'interactive' }, root));
      expect(interactive).toEqual(pass);

      fs.writeFileSync(saved, '/build-image/only/bin/bun\n');
      expect(run()).toBe('home');
      fs.writeFileSync(saved, `${fakeBun(path.join(tmp, 'broken', 'bun'), 'exit 132')}\n`);
      expect(run()).toBe('home');
      fs.writeFileSync(saved, `${fakeBun(path.join(tmp, 'old', 'bun'), 'echo 1.1.0')}\n`);
      expect(run()).toBe('home');
    });

    test(`${host}: a relative saved path never picks a program from the project the session is in`, () => {
      const root = checkout();
      fs.writeFileSync(path.join(root, '.gstack-bun-path'), 'bin/bun\n');
      const project = path.join(tmp, 'project');
      fakeBun(path.join(project, 'bin', 'bun'), `echo project >> '${tmp}/used'\necho 1.4.4`);
      fakeBun(path.join(project, '.bun', 'bin', 'bun'), `echo project >> '${tmp}/used'\necho 1.4.4`);
      const r = spawnSync(Bun.which('bash')!, [path.join(root, rel)], { cwd: project, input: payload('echo test'), env: { PATH: noBun, ...HEADLESS }, encoding: 'utf8', timeout: 20_000 });
      expect(parsed(r.stdout.trim())).toEqual(pass);
      expect(used()).toBe('');
    });

    test(`${host}: a bun on PATH that does not start counts as no Bun; one that starts and then fails still blocks`, () => {
      const PATH = `${path.dirname(fakeBun(path.join(tmp, 'bad', 'bun'), 'exit 127'))}:${noBun}`;
      expect(parsed(hook(rel, payload('echo test'), { ...HEADLESS, PATH }))).toEqual(pass);
      expect(parsed(hook(rel, payload('rm -rf /'), { ...HEADLESS, PATH })).hookSpecificOutput.permissionDecision).toBe('deny');
      fakeBun(path.join(tmp, 'bad', 'bun'), 'cat >/dev/null; exit 134');
      expect(parsed(hook(rel, payload('echo test'), { ...HEADLESS, PATH }))).toEqual(blocked('headless'));
      fakeBun(path.join(tmp, 'bad', 'bun'), 'if [ "$1" = --version ]; then echo 1.4.4; else exit 1; fi');
      expect(parsed(hook(rel, payload('echo test'), { ...HEADLESS, PATH }))).toEqual(blocked('headless'));
    });
  }

  test('setup saves the full path of the Bun it runs with, replaces a stale one, and writes nothing in a lab install', () => {
    const setup = fs.readFileSync(path.join(ROOT, 'setup'), 'utf8');
    const start = setup.indexOf('_BUN_SAVED="$(command -v bun');
    const block = setup.slice(start, setup.indexOf('\nesac\n', start) + 6);
    const dir = path.join(tmp, 'src');
    fs.mkdirSync(dir);
    const file = path.join(dir, '.gstack-bun-path');
    const bun = workingBun(path.join(tmp, 'b', 'bun'), 'setup');
    const run = (lab: string) => spawnSync(Bun.which('bash')!, ['-euc', `log() { echo "$*"; }\n${block}`], {
      env: { PATH: `${path.dirname(bun)}:${noBun}:/usr/bin:/bin`, SOURCE_GSTACK_DIR: dir, LAB_MODE: lab }, encoding: 'utf8', timeout: 10_000,
    });
    expect(run('1').status).toBe(0);
    expect(fs.readdirSync(dir)).toEqual([]);
    fs.writeFileSync(file, '/old/bun\n');
    expect(run('0')).toMatchObject({ status: 0, stdout: '', stderr: '' });
    expect(fs.readFileSync(file, 'utf8')).toBe(`${bun}\n`);
    expect(fs.readdirSync(dir)).toEqual(['.gstack-bun-path']);
    expect(spawnSync('git', ['check-ignore', '.gstack-bun-path'], { cwd: ROOT, timeout: 10_000 }).status).toBe(0);
  });
});
