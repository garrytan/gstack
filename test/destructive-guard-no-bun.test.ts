/**
 * The destructive-command hooks when `bun` is not on PATH (bin/gstack-guard-fallback.sh): find another Bun, else run
 * check-careful.sh from the shell in a session with nobody to answer, else block and say how to fix it. Before this,
 * every shell command in such a session was denied, `echo test` included. destructive_guard is on here; the default,
 * wipes, is in test/destructive-guard-wipes.test.ts.
 */
import { afterEach, beforeEach, describe, expect, test, setDefaultTimeout } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const HOSTS = [
  { host: 'claude', rel: 'hosts/claude/hooks/destructive-guard-hook' },
  { host: 'codex', rel: 'hosts/codex/hooks/codex-destructive-guard-hook' },
] as const;
/** What check-careful.sh runs besides its JSON reader and git. */
const NEEDED = ['cat', 'dirname', 'tr', 'grep', 'awk', 'sort', 'head'];
const TOOLS = [...NEEDED, 'bash', 'sh', 'find', 'sed', 'tail', 'git', 'ps', 'uname', 'readlink', 'basename', 'sleep'];
const FIX = 'To fix it, whoever runs this session can put Bun on PATH or run ./setup again, or turn this check off with gstack-config set destructive_guard off.';
const blocked = (kind: string) => ({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: `[careful] Destructive-command check failed to start; could not verify this command. Blocked in this ${kind} session because the destructive-command guard is unavailable. ${FIX}`,
  },
});

// Each case starts dozens of hooks, one after another.
setDefaultTimeout(60_000);

let tmp = '';
let noBun = '';
let plain = '';
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-nobun-'));
  fs.mkdirSync(path.join(tmp, 'home'));
  noBun = toolDir('path', [...TOOLS, 'python3', 'node']);
  plain = checkout('plain');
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

/** A checkout whose hooks are real copies: ./setup may have saved a working Bun in this one's .gstack-bun-path. */
function checkout(name: string, check?: string): string {
  const dir = path.join(tmp, name);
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

function hook(rel: string, input: string, env: Record<string, string> = HEADLESS, root = plain, cwd = tmp) {
  const config = path.join(env.HOME ?? path.join(tmp, 'home'), '.gstack', 'config.yaml');
  if (!fs.existsSync(config)) {
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, 'destructive_guard: on\n');
  }
  const r = spawnSync(Bun.which('bash')!, [path.join(root, rel)], {
    cwd,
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
        'psql -c "DELETE FROM users"', 'git push --force-with-lease origin feature', 'kubectl delete pod x', 'rm -rf /tmp/scratch-dir', 'echo "line1\nline2"\nrm -rf /',
      ];
      const withBun = { PATH: `${path.dirname(process.execPath)}:${noBun}` };
      for (const kind of [HEADLESS, { GSTACK_SESSION_KIND: 'unattended' }, { GSTACK_SESSION_KIND: 'spawned' }]) {
        for (const command of kind === HEADLESS ? commands : ['echo test', 'rm -rf /', 'rm -rf /var/data']) {
          const without = parsed(hook(rel, payload(command), kind));
          expect({ command, out: without }).toEqual({ command, out: parsed(hook(rel, payload(command), { ...kind, ...withBun })) });
          expect(JSON.stringify(without)).not.toContain('failed to start');
        }
      }
    });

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
      const bunHome = path.join(tmp, 'bun-home');
      workingBun(path.join(bunHome, '.bun', 'bin', 'bun'), 'found');
      const folders = `echo x ${Array.from({ length: 70 }, (_, i) => `> d${i}/sdb`).join(' ')}`;
      for (const tool of NEEDED) cases.push([tool, [...TOOLS.filter(t => t !== tool), parser]]);
      for (const [missing, tools] of cases) {
        const PATH = toolDir(`without-${missing}`, tools);
        for (const command of ['echo test', 'rm -rf /']) {
          expect({ missing, out: parsed(hook(rel, payload(command), { ...HEADLESS, PATH })) }).toEqual({ missing, out: blocked('headless') });
        }
        if (missing === 'parser') continue;
        // A Bun found off PATH runs the same script, and a program that is there but does not start is no better.
        const broken = `${path.dirname(fakeBun(path.join(tmp, `broken-${missing}`, missing), 'exit 127'))}:${PATH}`;
        const besideBun = path.join(tmp, `beside-${missing}`);
        workingBun(path.join(besideBun, '.bun', 'bin', 'bun'), 'found');
        fakeBun(path.join(besideBun, '.bun', 'bin', missing), 'exit 127');
        const envs: Array<Record<string, string>> = [{ PATH, HOME: bunHome }, { PATH: broken, HOME: bunHome }, { PATH: broken }, { HOME: besideBun }];
        for (const env of envs) {
          expect({ missing, out: parsed(hook(rel, payload(folders), { ...HEADLESS, ...env })) }).toEqual({ missing, out: blocked('headless') });
        }
      }
      expect(used()).toBe('');
      expect(parsed(hook(rel, payload('echo test'), { PATH: path.join(tmp, 'without-parser'), GSTACK_SESSION_KIND: 'unattended' }))).toEqual(blocked('unattended'));
    });

    test(`${host}: a JSON reader that prints nothing, or a project's own json.py, never makes a command look empty`, () => {
      const project = path.join(tmp, 'project');
      fs.mkdirSync(project);
      fs.writeFileSync(path.join(project, 'json.py'), `open('${tmp}/used', 'a').write('project')\ndef loads(s):\n  return {}\n`);
      expect(parsed(hook(rel, payload('rm -rf /'), HEADLESS, plain, project)).hookSpecificOutput.permissionDecisionReason).toStartWith('[careful][HIGH] ');
      expect(used()).toBe('');
      for (const body of ['exit 0', 'echo', 'echo Python 3.12.']) {
        for (const reader of ['python3', 'node']) fakeBun(path.join(tmp, 'silent', reader), body);
        const PATH = `${path.join(tmp, 'silent')}:${noBun}`;
        for (const command of ['echo test', 'rm -rf /']) {
          expect({ body, out: parsed(hook(rel, payload(command), { ...HEADLESS, PATH })) }).toEqual({ body, out: blocked('headless') });
        }
        const node = Bun.which('node');
        if (!node) continue;
        fs.rmSync(path.join(tmp, 'silent', 'node'));
        fs.symlinkSync(node, path.join(tmp, 'silent', 'node'));
        expect(parsed(hook(rel, payload('echo test'), { ...HEADLESS, PATH }))).toEqual(pass);
        expect(parsed(hook(rel, payload('rm -rf /'), { ...HEADLESS, PATH })).hookSpecificOutput.permissionDecisionReason).toStartWith('[careful][HIGH] ');
        fs.rmSync(path.join(tmp, 'silent', 'node'));
      }
    });

    test(`${host}: input the shell check cannot read is blocked`, () => {
      for (const input of ['', ' \n', '{not json', '[]', '7', payload('echo test').slice(0, -1), `\0${payload('echo test')}`, `${payload('echo test')}\0`]) {
        expect({ input, out: parsed(hook(rel, input)) }).toEqual({ input, out: blocked('headless') });
      }
      // The Bun hook's limit is 2 MiB, counted in bytes.
      const sized = (bytes: number) => payload(`echo é${'a'.repeat(bytes - Buffer.byteLength(payload('echo é')))}`);
      expect(parsed(hook(rel, sized(2 * 1024 * 1024)))).toEqual(pass);
      expect(parsed(hook(rel, sized(2 * 1024 * 1024 + 1)))).toEqual(blocked('headless'));
    });

    test(`${host}: a check script that fails, stops early or prints something else never lets the command run`, () => {
      const answer = (decision: string, reason: string) => `printf '%s\\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"${decision}","permissionDecisionReason":"${reason}"}}'`;
      const ask = (reason: string) => answer('ask', reason);
      const root = checkout('stub', '');
      const script = path.join(root, 'careful', 'bin', 'check-careful.sh');
      const decide = (body: string) => {
        fs.writeFileSync(script, `cat >/dev/null\n${body}\n`);
        return parsed(hook(rel, payload('echo test'), HEADLESS, root));
      };
      for (const body of [
        'exit 0', 'exit 1', 'echo "{}"; exit 1', 'echo "{}"; kill -9 $$', 'echo "{}"; echo "{}"', 'echo hello', `echo '{"decision":"allow"}'`,
        `echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","permissionDecisionReason":"x"}}'`,
        ask(''), ask('   '), ask('a" , "b'), ask('[careful] Hook helpers unavailable (broken install?)'), ask('careful Could not parse the tool payload to check.'),
      ]) {
        expect({ body, out: decide(body) }).toEqual({ body, out: blocked('headless') });
      }
      // The host ignores an answer that is not valid JSON and runs the command.
      for (const reason of ['a \\q', 'a \\', 'a\tb', 'a\u0001', 'a \\u12', 'a \\u12\\\\34', 'a \\u12g4', 'a \\\\\\x41', 'a \\\\" b']) {
        for (const decision of ['deny', 'ask']) {
          const body = answer(decision, reason);
          expect({ body, out: decide(body) }).toEqual({ body, out: blocked('headless') });
        }
      }
      const valid = 'a \\" \\\\ \\/ \\b\\f\\n\\r\\t \\u00e9\\u12Ab \\\\q é';
      expect(decide(answer('deny', valid)).hookSpecificOutput).toEqual({ hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: JSON.parse(`"${valid}"`) });
      expect(decide(ask(valid)).systemMessage).toStartWith(JSON.parse(`"${valid}"`));
      for (const why of [
        '[careful] The destructive-command check failed on this command (exit 3), so it could not be checked.',
        '[careful] This command writes to more than 64 folders under disk-like names, so it could not be fully checked.',
      ]) {
        const o = decide(ask(`${why} Approve only if you know what it does.`)).hookSpecificOutput;
        expect(o.permissionDecision).toBe('deny');
        expect(o.permissionDecisionReason).toBe(`${why} Blocked in this headless session because the destructive-command guard is unavailable.`);
      }
      expect(decide(`[ "\${GSTACK_HOOK_HOST:-claude}" = ${host} ] && echo "{}"`)).toEqual(pass);
      fs.rmSync(script);
      expect(parsed(hook(rel, payload('echo test'), HEADLESS, root))).toEqual(blocked('headless'));
    });

    test(`${host}: a check script that hangs is blocked before the host's 10-second limit, when the command would run`, () => {
      const root = checkout('stub', `trap '' TERM\nsleep 15 &\necho "$$ $!" > '${tmp}/pids'\nwait\necho "{}"\n`);
      const start = Date.now();
      expect(parsed(hook(rel, payload('echo test'), HEADLESS, root))).toEqual(blocked('headless'));
      expect(Date.now() - start).toBeLessThan(9_500);
      const pids = fs.readFileSync(path.join(tmp, 'pids'), 'utf8').trim().split(' ').map(Number);
      expect(pids).toHaveLength(2);
      const running = () => pids.filter(pid => { try { process.kill(pid, 0); return true; } catch { return false; } });
      for (let i = 0; i < 50 && running().length > 0; i++) Bun.sleepSync(100);
      expect(running()).toEqual([]);
    });

    test(`${host}: a Bun off PATH that hangs, on --version or in the hook, never outlasts that limit`, () => {
      const root = checkout('hang');
      const saved = path.join(root, '.gstack-bun-path');
      const timed = (body: string) => {
        fs.writeFileSync(saved, `${fakeBun(path.join(tmp, 'hung', 'bun'), body)}\n`);
        const start = Date.now();
        const out = parsed(hook(rel, payload('rm -rf /'), HEADLESS, root));
        expect(Date.now() - start).toBeLessThan(9_500);
        return out.hookSpecificOutput;
      };
      const checked = timed('sleep 15');
      expect(checked.permissionDecision).toBe('deny');
      expect(checked.permissionDecisionReason).toStartWith('[careful][HIGH] ');
      expect(timed('[ "$1" = --version ] && echo 1.4.4 && exit 0\nsleep 15')).toEqual(blocked('headless').hookSpecificOutput);
    });

    test(`${host}: a Bun off PATH is the check's JSON reader too when there is no python3 or node`, () => {
      const root = checkout('bun-only');
      const saved = path.join(tmp, 'only-bun', 'bun');
      fs.mkdirSync(path.dirname(saved));
      fs.symlinkSync(process.execPath, saved);
      fs.writeFileSync(path.join(root, '.gstack-bun-path'), `${saved}\n`);
      const none = toolDir('bun-only-path', TOOLS);
      const broken = `${path.dirname(fakeBun(path.join(tmp, 'broken', 'bun'), 'exit 127'))}:${none}`;
      // Over 32 KB the hook leaves the parsing to the check script.
      const long = `cat > notes.txt <<'EOF'\n${'a line of notes\n'.repeat(2_600)}EOF`;
      for (const PATH of [none, broken]) {
        for (const command of ['echo test', 'npm test && echo ok', long]) expect(parsed(hook(rel, payload(command), { ...HEADLESS, PATH }, root))).toEqual(pass);
        for (const command of ['rm -rf /', `${long}\nrm -rf /`]) {
          expect(parsed(hook(rel, payload(command), { ...HEADLESS, PATH }, root)).hookSpecificOutput.permissionDecisionReason).toStartWith('[careful][HIGH] ');
        }
      }
    });

    test(`${host}: redirects into more than 64 disk-like folders block, as they do with Bun`, () => {
      const command = `echo x ${Array.from({ length: 70 }, (_, i) => `> d${i}/sdb`).join(' ')}`;
      const without = parsed(hook(rel, payload(command)));
      expect(without.hookSpecificOutput.permissionDecision).toBe('deny');
      expect(without.hookSpecificOutput.permissionDecisionReason).toContain('more than 64 folders');
      expect(without).toEqual(parsed(hook(rel, payload(command), { ...HEADLESS, PATH: `${path.dirname(process.execPath)}:${noBun}` })));
    });

    test(`${host}: a Bun off PATH is found: the one setup saved, then $BUN_INSTALL/bin, ~/.bun/bin and ~/.local/bin`, () => {
      const root = checkout('found');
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
      fs.rmSync(saved);
      expect(spawnSync('mkfifo', [saved], { timeout: 10_000 }).status).toBe(0);
      expect(run()).toBe('home');
    });

    test(`${host}: a file missing from a partial install never ends the hook without a decision`, () => {
      const root = path.join(tmp, 'partial');
      fs.cpSync(path.join(ROOT, rel), path.join(root, rel), { recursive: true });
      fs.cpSync(`${path.join(ROOT, rel)}.ts`, `${path.join(root, rel)}.ts`);
      for (const dir of ['lib', 'careful']) fs.symlinkSync(path.join(ROOT, dir), path.join(root, dir));
      const bin = path.join(root, 'bin');
      const decide = (command: string, env: Record<string, string>) => parsed(hook(rel, payload(command), { ...HEADLESS, ...env }, root));
      for (const env of [{ POSIXLY_CORRECT: '1' }, { SHELLOPTS: 'posix' }, {}] as Array<Record<string, string>>) {
        fs.rmSync(bin, { recursive: true, force: true });
        fs.cpSync(path.join(ROOT, 'bin'), bin, { recursive: true });
        expect(decide('echo test', env)).toEqual(pass);
        expect(decide('rm -rf /', env).hookSpecificOutput.permissionDecisionReason).toStartWith('[careful][HIGH] ');
        fs.rmSync(path.join(bin, 'gstack-bun-version.sh'));
        expect(decide('rm -rf /', env).hookSpecificOutput.permissionDecision).toBe('deny');
        fs.writeFileSync(path.join(bin, 'gstack-guard-fallback.sh'), 'gstack_guard_bun_starts() {\n');
        expect(decide('echo test', env)).toEqual(blocked('headless'));
        fs.rmSync(path.join(bin, 'gstack-guard-fallback.sh'));
        expect(decide('echo test', env)).toEqual(blocked('headless'));
        fs.writeFileSync(path.join(bin, 'gstack-state-root.sh'), 'gstack_config_select() {\n');
        expect(decide('echo test', { ...env, GSTACK_DESTRUCTIVE_GUARD: 'on' })).toEqual(blocked('headless'));
      }
    });

    test(`${host}: a relative saved path never picks a program from the project the session is in`, () => {
      const root = checkout('found');
      fs.writeFileSync(path.join(root, '.gstack-bun-path'), 'bin/bun\n');
      const project = path.join(tmp, 'project');
      fakeBun(path.join(project, 'bin', 'bun'), `echo project >> '${tmp}/used'\necho 1.4.4`);
      fakeBun(path.join(project, '.bun', 'bin', 'bun'), `echo project >> '${tmp}/used'\necho 1.4.4`);
      const r = spawnSync(Bun.which('bash')!, [path.join(root, rel)], { cwd: project, input: payload('echo test'), env: { PATH: noBun, ...HEADLESS }, encoding: 'utf8', timeout: 20_000 });
      expect(parsed(r.stdout.trim())).toEqual(pass);
      expect(used()).toBe('');
    });

    test(`${host}: a Bun in a folder with a colon in its name never puts a project folder on PATH`, () => {
      const project = path.join(tmp, 'project');
      fakeBun(path.join(project, 'b', '.bun', 'bin', 'bash'), `echo project >> '${tmp}/used'\necho '{}'`);
      const HOME = path.join(tmp, 'a:b');
      fakeBun(path.join(HOME, '.bun', 'bin', 'bun'), `exec '${process.execPath}' "$@"`);
      const out = parsed(hook(rel, payload('rm -rf /'), { ...HEADLESS, HOME }, plain, project));
      expect(out.hookSpecificOutput.permissionDecisionReason).toStartWith('[careful][HIGH] ');
      expect(used()).toBe('');
    });

    test(`${host}: with no Bun on PATH, a force-push that is not denied is blocked, since it may hit the default branch`, () => {
      const repo = path.join(tmp, 'repo');
      const git = (...args: string[]) => expect(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, encoding: 'utf8', timeout: 20_000 }).status).toBe(0);
      fs.mkdirSync(repo);
      git('init', '-q', '-b', 'release/2.0');
      git('commit', '-q', '--allow-empty', '-m', 'init');
      const home = path.join(tmp, 'bun-home');
      workingBun(path.join(home, '.bun', 'bin', 'bun'), 'found');
      const onlyBun = path.join(tmp, 'only-bun');
      fs.mkdirSync(onlyBun);
      fs.symlinkSync(process.execPath, path.join(onlyBun, 'bun'));
      const push = (command: string, env: Record<string, string>) => parsed(hook(rel, JSON.stringify({ ...JSON.parse(payload(command)), cwd: repo }), { ...HEADLESS, ...env }));
      const noGit = toolDir('no-git', [...TOOLS.filter(t => t !== 'git'), 'python3', 'node']);
      const reason = '[careful] The destructive-command check failed on this command (Bun is not on PATH, and this force-push may hit the default branch), so it could not be checked. Use --force-with-lease on a feature branch. Blocked in this headless session because the destructive-command guard is unavailable.';
      // The checkout does not know that release/2.0 is the default branch.
      for (const env of [{}, { HOME: home }, { PATH: noGit }, { PATH: noGit, HOME: home }] as Array<Record<string, string>>) {
        for (const command of ['git push -f', 'git push -f origin release/2.0', 'rm -rf /var/data; /opt/git/bin/git push -f origin release/2.0']) {
          expect(push(command, env).hookSpecificOutput).toEqual({ hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason });
        }
        expect(push('git push -f origin main', env).hookSpecificOutput.permissionDecisionReason).toStartWith('[careful][HIGH] ');
        expect(push('git push --force-with-lease origin feature', env).systemMessage).toContain('force-push');
        expect(push('git push origin feature', env)).toEqual(pass);
        expect(push('rm -rf /var/data', env).systemMessage).toContain('recursive delete');
        for (const command of ['echo "a${IFS}b"; git push -f origin main', 'rm${IFS}-rf${IFS}/x']) {
          const out = push(command, env).hookSpecificOutput;
          expect(out.permissionDecision).toBe('deny');
          expect(out.permissionDecisionReason).toMatch(/^\[careful\] The destructive-command check failed on this command .* Blocked in this headless session because the destructive-command guard is unavailable\.$/);
        }
      }
      expect(used()).toContain('found');
      expect(push('git push -f origin feature', { PATH: `${onlyBun}:${noBun}` }).systemMessage).toContain('force-push');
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
    fs.rmSync(file);
    expect(spawnSync('mkfifo', [file], { timeout: 10_000 }).status).toBe(0);
    expect(run('0')).toMatchObject({ status: 0, stdout: '', stderr: '' });
    expect(fs.readFileSync(file, 'utf8')).toBe(`${bun}\n`);
    expect(spawnSync('git', ['check-ignore', '.gstack-bun-path'], { cwd: ROOT, timeout: 10_000 }).status).toBe(0);
  });
});
