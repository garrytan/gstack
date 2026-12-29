/**
 * Every program check-careful.sh starts costs 1 to 3 ms on Linux and 10 to 140 ms on Windows, before each Bash command
 * (#5930). An ordinary command starts one, the awk that reads it. The rest of these cases hold the answers that the
 * programs it no longer starts used to give.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { carefulDecision, fieldsFitVariable } from '../hosts/claude/hooks/destructive-guard-hook.ts';
import { HOOK_FIELDS_ENV, HOOK_FIELDS_FLAG, hookFields, parseHookPayload } from '../lib/hook-payload';
import { resolveWindowsBash } from '../lib/script-invocation';
import { usePrivateStateRoot } from './helpers/private-state-root';

usePrivateStateRoot();
const CHECK = path.resolve(import.meta.dir, '../careful/bin/check-careful.sh').replace(/\\/g, '/');
const found = process.platform === 'win32' ? resolveWindowsBash() : null;
const BASH = found?.ok ? found.bash : 'bash';
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-careful-fewer-'));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

const payload = (command: string, extra: Record<string, unknown> = {}) => JSON.stringify({ tool_name: 'Bash', cwd: '/c/x', tool_input: { command, ...extra } });
const frameOf = (json: string) => hookFields(parseHookPayload(new TextEncoder().encode(json))!, ['command'])!.frame;

/** Runs the check with `shims` first on PATH, so `$1` is a folder of stand-in programs. */
function check(json: string, o: { root?: string; shims?: string; frame?: boolean; env?: Record<string, string> } = {}) {
  const root = o.root ?? base;
  const args = o.frame ? [CHECK, HOOK_FIELDS_FLAG] : [CHECK];
  const argv = o.shims ? ['-c', 'PATH="$(cd "$1" && pwd):$PATH"; shift; exec "$BASH" "$@"', 'x', o.shims.replace(/\\/g, '/'), ...args] : args;
  const r = spawnSync(BASH, argv, {
    input: json, cwd: base, encoding: 'utf8', timeout: 30_000,
    env: { PATH: process.env.PATH ?? '', HOME: root, GSTACK_STATE_ROOT: root, ...(o.frame ? { [HOOK_FIELDS_ENV]: frameOf(json) } : {}), ...o.env },
  });
  return JSON.parse(r.stdout).hookSpecificOutput?.permissionDecision ?? 'pass';
}

function folder(name: string, files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(base, name));
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text, { mode: 0o755 });
  return dir;
}

describe('the check before each Bash command', () => {
  test('an ordinary command starts one program', () => {
    const names = ['awk', 'cat', 'dirname', 'find', 'git', 'grep', 'node', 'bun', 'python3', 'sed', 'sort', 'tr'];
    const log = path.join(base, 'started').replace(/\\/g, '/');
    const shims = folder('count-', Object.fromEntries(names.map((n) => [n, `#!/bin/sh\necho ${n} >> "${log}"\nPATH="\${PATH#*:}"\nexec ${n} "$@"\n`])));
    for (const command of ['Npm run build && ls | wc -l', 'echo "merge the target"', 'rm -rf node_modules', "cat <<'EOF' > a.txt\nDROP the high marks\nEOF"]) {
      fs.rmSync(log, { force: true });
      expect({ command, v: check(payload(command), { shims, frame: true }) }).toEqual({ command, v: 'pass' });
      expect({ command, started: fs.readFileSync(log, 'utf8').trim().split('\n') }).toEqual({ command, started: ['awk'] });
    }
  }, 60_000);

  test('capitals still count beside text that is not ASCII, and masked text still does not', () => {
    const cases: Array<[string, string]> = [
      ['echo "\u00c9t\u00e9"; psql -c "Drop Table Users"', 'ask'], ['psql -c "DROP TABLE users"', 'ask'],
      ['git commit -m "Drop Table: psql -c DROP TABLE x"', 'pass'], ["gh pr create --title 'rm -rf ~'", 'pass'],
      ["grep 'rm -rf ~' notes.md", 'pass'], ["cd a;rg>/dev/null 'rm -rf ~' notes.md", 'pass'], ["xargs rg 'rm -rf ~'", 'deny'],
    ];
    for (const [command, v] of cases) expect({ command, v: check(payload(command)) }).toEqual({ command, v });
  }, 60_000);

  test('a tr that fails ends in a question, never in "no disk is written"', () => {
    const shims = folder('broken-', { tr: '#!/bin/sh\nexit 1\n' });
    expect(check(payload("echo hi >'/dev'/sdb"), { shims })).toBe('ask');
  }, 30_000);

  test('a shell set to ignore capitals does not take /etc/DIST for build output', () => {
    const rc = path.join(folder('rc-', { rc: 'shopt -s nocasematch\n' }), 'rc').replace(/\\/g, '/');
    expect(check(payload('rm -rf /etc/DIST'), { env: { BASH_ENV: rc } })).toBe('ask');
    expect(check(payload('rm -rf /srv/dist'), { env: { BASH_ENV: rc } })).toBe('pass');
  }, 30_000);

  test('a broken handover whose JSON cannot be read either never passes', () => {
    const shims = folder('nocat-', { cat: '#!/bin/sh\nexit 1\n' });
    const json = payload('rm -rf /');
    const r = spawnSync(BASH, ['-c', 'PATH="$(cd "$1" && pwd):$PATH"; shift; exec "$BASH" "$@"', 'x', shims.replace(/\\/g, '/'), CHECK, HOOK_FIELDS_FLAG], {
      input: json, cwd: base, encoding: 'utf8', timeout: 30_000, env: { PATH: process.env.PATH ?? '', HOME: base, GSTACK_STATE_ROOT: base, [HOOK_FIELDS_ENV]: 'no frame' },
    });
    expect(r.stdout.trim()).not.toBe('{}');
    expect(r.status).not.toBe(0);
  }, 30_000);

  test('project rules are found in every folder, whatever GLOBIGNORE says, but not through a link', () => {
    const rule = 'careful-patterns.txt';
    const slug = path.basename(base);
    for (const name of [slug, `.${slug}`, `..${slug}`]) {
      const root = fs.mkdtempSync(path.join(base, 'rules-'));
      fs.mkdirSync(path.join(root, 'projects', name), { recursive: true });
      fs.writeFileSync(path.join(root, 'projects', name, rule), 'frobnicate\n');
      const r = spawnSync(BASH, ['-x', CHECK], { input: payload('frobnicate now'), cwd: base, env: { PATH: process.env.PATH ?? '', HOME: root, GSTACK_STATE_ROOT: root, GLOBIGNORE: '*' }, encoding: 'utf8', timeout: 30_000 });
      expect({ name, looksUpProject: r.stderr.includes('bin/gstack-slug') }).toEqual({ name, looksUpProject: true });
    }
    if (process.platform === 'win32') return;
    const root = fs.mkdtempSync(path.join(base, 'linked-'));
    const real = folder('real-', { [rule]: 'frobnicate\n' });
    fs.mkdirSync(path.join(root, 'projects'));
    fs.symlinkSync(real, path.join(root, 'projects', slug));
    expect(check(payload('frobnicate now'), { root })).toBe('pass');
  }, 60_000);

  test('a rule in the state folder asks, and a broken one is skipped', () => {
    const root = folder('own-', { 'careful-patterns.txt': '(\nfrobnicate +now\n' });
    expect(check(payload('frobnicate now'), { root })).toBe('ask');
    expect(check(payload('frobnicate later'), { root })).toBe('pass');
  }, 30_000);
});

describe('the parsed command that the hook hands over', () => {
  test('gives the answer the JSON gives, on Windows too, and with JSON too long for the pipe', async () => {
    const commands = ['ls | wc', 'git push --force', 'cat <<EOF\nline\nEOF\nkubectl delete ns x', 'echo "a\tb"; docker rm -f web', '/c/x/y.sh C:\\a;C:\\b "%PATH%" $HOME', "echo 'q\"q'; psql -c 'drop table t'"];
    for (const command of commands) {
      const json = payload(command, { description: 'x'.repeat(200_000) });
      const v = check(json);
      expect(fieldsFitVariable(frameOf(json), 'win32')).toBe(true);
      const got = spawnSync(BASH, ['-c', `printf %s "$${HOOK_FIELDS_ENV}"`], { env: { PATH: process.env.PATH ?? '', [HOOK_FIELDS_ENV]: frameOf(json) }, encoding: 'utf8', timeout: 30_000 });
      expect(got.stdout).toBe(frameOf(json));
      expect({ command, v: check(json, { frame: true }) }).toEqual({ command, v });
      const saved = process.env.GSTACK_DESTRUCTIVE_GUARD;
      process.env.GSTACK_DESTRUCTIVE_GUARD = 'on';
      const hook = await carefulDecision(json).finally(() => {
        if (saved === undefined) delete process.env.GSTACK_DESTRUCTIVE_GUARD;
        else process.env.GSTACK_DESTRUCTIVE_GUARD = saved;
      });
      expect({ command, v: hook && 'decision' in hook ? (hook.decision.hookSpecificOutput?.permissionDecision ?? 'pass') : hook }).toEqual({ command, v });
    }
  }, 120_000);

  test('on Windows only short plain ASCII travels in a variable', () => {
    expect(fieldsFitVariable('head\nBash\nC:/x\ncommand\nls\t-la.', 'win32')).toBe(true);
    for (const frame of ['caf\u00e9.', 'a\r\nb.', 'a\x01.', 'x'.repeat(16385)]) expect(fieldsFitVariable(frame, 'win32')).toBe(false);
    expect(fieldsFitVariable('caf\u00e9.', 'linux')).toBe(true);
    expect(fieldsFitVariable('x'.repeat(32769), 'linux')).toBe(false);
  });
});
