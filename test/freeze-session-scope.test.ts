/**
 * A /freeze boundary belongs to the session that set it (#5636). The real writer (freeze/bin/freeze-state.sh), the
 * Claude Code hook (freeze/bin/check-freeze.sh) and the Codex hook (hosts/codex/hooks/codex-freeze-hook) run against
 * one scratch state root, as two sessions of one user do.
 *
 * The other half of the contract is what must still be refused: a session that cannot be told apart from a frozen one,
 * and every session under the shared boundary that is kept when the tool gives no session id.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const WRITER = path.join(ROOT, 'freeze', 'bin', 'freeze-state.sh');
const CLAUDE_HOOK = path.join(ROOT, 'freeze', 'bin', 'check-freeze.sh');
const CODEX_HOOK = path.join(ROOT, 'hosts', 'codex', 'hooks', 'codex-freeze-hook');
const A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';

let dir = '';
let state = '';
let folderA = '';
let folderB = '';
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-freeze-session-')));
  state = path.join(dir, 'state');
  folderA = path.join(dir, 'a');
  folderB = path.join(dir, 'b');
  for (const d of [state, folderA, folderB]) fs.mkdirSync(d);
});
afterEach(() => {
  try { fs.chmodSync(sessions(), 0o755); } catch { /* most tests never lock it */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

const sessions = () => path.join(state, 'freeze-sessions');
const shared = () => path.join(state, 'freeze-dir.txt');
const own = (id: string) => path.join(sessions(), `${id}.txt`);
const env = (extra: Record<string, string> = {}): Record<string, string> => ({ PATH: process.env.PATH ?? '', HOME: dir, GSTACK_STATE_ROOT: state, ...extra });
const claudeShell = (id: string) => ({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: id });
const codexShell = (id: string) => ({ CODEX_THREAD_ID: id, CODEX_SESSION_ID: id });

function write(args: string[], tool: Record<string, string> = {}): string {
  const r = spawnSync('bash', [WRITER, ...args], { env: env(tool), encoding: 'utf8', timeout: 30_000 });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
}

function answer(argv: string[], payload: unknown, extra: Record<string, string> = {}): string {
  const r = spawnSync(argv[0], argv.slice(1), {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload), cwd: dir, env: env(extra), encoding: 'utf8', timeout: 30_000,
  });
  expect(r.status, r.stderr).toBe(0);
  const out = r.stdout.trim();
  const decision = out === '' ? undefined : JSON.parse(out).hookSpecificOutput;
  return decision ? `${decision.permissionDecision}: ${decision.permissionDecisionReason}` : 'allow';
}

type Host = { name: string; shell: (id: string) => Record<string, string>; edit: (id: unknown, file: string, extra?: Record<string, string>) => string };
const withId = (id: unknown, rest: Record<string, unknown>) => (id === undefined ? rest : { session_id: id, ...rest });
const HOSTS: Host[] = [
  {
    name: 'Claude Code',
    shell: claudeShell,
    edit: (id, file, extra) => answer(['bash', CLAUDE_HOOK], withId(id, { hook_event_name: 'PreToolUse', tool_name: 'Edit', cwd: dir, tool_input: { file_path: file } }), extra),
  },
  {
    name: 'Codex',
    shell: codexShell,
    edit: (id, file, extra) => answer(['bash', CODEX_HOOK], withId(id, {
      hook_event_name: 'PreToolUse', tool_name: 'apply_patch', cwd: dir,
      tool_input: { command: `*** Begin Patch\n*** Add File: ${file}\n+x\n*** End Patch` },
    }), extra),
  },
];

describe.skipIf(process.platform === 'win32')('/freeze belongs to one session', () => {
  for (const host of HOSTS) {
    const inA = () => path.join(folderA, 'x.ts');
    const inB = () => path.join(folderB, 'x.ts');

    test(`${host.name}: two sessions each keep their own boundary, and /unfreeze removes only its own`, () => {
      const first = write(['set', folderA], host.shell(A));
      expect(host.edit(B, inB())).toBe('allow');
      write(['set', folderB], host.shell(B));
      expect(host.edit(A, inA())).toBe('allow');
      expect(host.edit(A, inB())).toMatch(/^deny: \[freeze\] Blocked: .* is outside the freeze boundary/);
      expect(host.edit(B, inB())).toBe('allow');
      expect(host.edit(B, inA())).toMatch(/^deny: .* is outside the freeze boundary/);

      expect(write(['clear'], host.shell(B))).toContain('1 other session(s) keep their own boundary');
      expect(host.edit(B, inA())).toBe('allow');
      expect(host.edit(A, inB())).toMatch(/^deny: .* is outside the freeze boundary/);
      expect(write(['clear'], host.shell(B))).toContain('no edit boundary was set for this session');
      expect(host.edit(A, inB())).toMatch(/^deny: /);
      write(['clear'], host.shell(A));
      expect(host.edit(A, inB())).toBe('allow');
      expect(first).toContain('FREEZE_SCOPE=session');
    });

    test(`${host.name}: a session id that cannot be read for sure is refused while any session is frozen`, () => {
      write(['set', folderA], host.shell(A));
      for (const id of [undefined, null, '', 7, [A], { id: A }, 'short', '../freeze-dir', `${A}\n`, `${A}/x`, 'x'.repeat(129)]) {
        expect({ id, out: host.edit(id, inA()) }).toEqual({ id, out: expect.stringMatching(/^deny: \[freeze\] Blocked: cannot tell which session/) });
      }
      write(['clear'], host.shell(A));
      expect(host.edit(undefined, inB())).toBe('allow');
    });

    test(`${host.name}: a session file that is damaged, linked or unreadable is refused`, () => {
      write(['set', folderA], host.shell(A));
      const good = fs.readFileSync(own(A), 'utf8');
      for (const text of ['', '\n', `\n${good.split('\n')[1]}\n`, `${folderB}\n`]) {
        fs.writeFileSync(own(A), text);
        expect({ text, out: host.edit(A, inB()) }).toEqual({ text, out: expect.stringMatching(/^deny: .*damaged/) });
      }
      fs.rmSync(own(A));
      fs.symlinkSync(path.join(dir, 'gone'), own(A));
      expect(host.edit(A, inA())).toMatch(/^deny: /);
      fs.rmSync(own(A));
      fs.mkdirSync(own(A));
      expect(host.edit(A, inA())).toMatch(/^deny: /);
      fs.rmSync(sessions(), { recursive: true });
      fs.writeFileSync(sessions(), 'not a folder', { mode: 0o755 });
      expect(host.edit(A, inA())).toMatch(/^deny: /);
    });

    test.skipIf(process.getuid?.() === 0)(`${host.name}: a session folder that cannot be opened is refused`, () => {
      write(['set', folderA], host.shell(A));
      fs.chmodSync(sessions(), 0o000);
      expect(host.edit(A, inB())).toMatch(/^deny: /);
      expect(host.edit(B, inB())).toMatch(/^deny: /);
    });

    test(`${host.name}: the shared boundary restricts every session without its own, and /unfreeze still removes it`, () => {
      expect(write(['set', folderA])).toContain('FREEZE_SCOPE=shared');
      expect(fs.existsSync(shared())).toBe(true);
      for (const id of [A, B, undefined]) {
        expect(host.edit(id, inA())).toBe('allow');
        expect(host.edit(id, inB())).toMatch(/^deny: .* is outside the freeze boundary/);
      }
      expect(write(['set', folderB], host.shell(B))).toContain(`still restricts your other sessions: ${folderA}`);
      expect(host.edit(B, inB())).toBe('allow');
      expect(host.edit(A, inB())).toMatch(/^deny: /);
      expect(write(['clear'], host.shell(B))).toContain(`a boundary shared by all sessions now applies here: ${folderA}`);
      expect(host.edit(B, inB())).toMatch(/^deny: /);
      write(['clear'], host.shell(B));
      expect(host.edit(A, inB())).toBe('allow');
    });
  }

  test('Claude Code: the session is read by whichever parser is there, and with none the edit is refused', () => {
    write(['set', folderA], claudeShell(A));
    const tools = ['bash', 'cat', 'dirname', 'readlink', 'sed', 'tr', 'printf'];
    for (const parser of ['python3', 'node', 'bun', null]) {
      const bin = path.join(dir, `bin-${parser}`);
      fs.mkdirSync(bin);
      for (const tool of [...tools, ...(parser ? [parser] : [])]) {
        const real = tool === 'bun' ? process.execPath : Bun.which(tool);
        if (real) fs.symlinkSync(real, path.join(bin, tool));
      }
      const edit = (id: string, file: string) => HOSTS[0].edit(id, file, { PATH: bin });
      if (parser) {
        expect({ parser, out: edit(B, path.join(folderB, 'x')) }).toEqual({ parser, out: 'allow' });
        expect({ parser, out: edit(A, path.join(folderA, 'x')) }).toEqual({ parser, out: 'allow' });
        expect(edit(A, path.join(folderB, 'x'))).toMatch(/^deny: .* is outside the freeze boundary/);
      } else {
        for (const id of [A, B]) expect(edit(id, path.join(folderB, 'x'))).toMatch(/^deny: \[freeze\] Blocked: cannot tell which session/);
      }
    }
  });

  test('a payload that is not one JSON object is refused while any session is frozen', () => {
    write(['set', folderA], claudeShell(A));
    for (const raw of ['', 'not json', '[]', 'null', `"${A}"`]) {
      for (const hook of [CLAUDE_HOOK, CODEX_HOOK]) expect({ raw, hook, out: answer(['bash', hook], raw) }).toEqual({ raw, hook, out: expect.stringMatching(/^deny: /) });
    }
  });

  test('the Codex hook refuses when bun is missing and any session is frozen', () => {
    write(['set', folderA], codexShell(A));
    const bin = path.join(dir, 'no-bun');
    fs.mkdirSync(bin);
    for (const tool of ['bash', 'dirname', 'cat']) fs.symlinkSync(Bun.which(tool)!, path.join(bin, tool));
    expect(HOSTS[1].edit(B, path.join(folderB, 'x'), { PATH: bin })).toMatch(/^deny: \[freeze\] Codex freeze hook failed to run.*delete the file of that session in freeze-sessions/);
    write(['clear'], codexShell(A));
    expect(HOSTS[1].edit(B, path.join(folderB, 'x'), { PATH: bin })).toBe('allow');
  });

  test('a patch too large to read names the folder of the session boundary /unfreeze here cannot remove', () => {
    write(['set', folderA], codexShell(A));
    expect(HOSTS[1].edit(B, `${path.join(folderB, 'x')}\n+${'x'.repeat(2 * 1024 * 1024)}`)).toContain(`delete the file of that session in ${sessions()}.`);
    expect(write(['clear'], codexShell(B))).toContain(`1 other session(s) keep their own boundary, in ${sessions()}.`);
  });

  for (const { name, edit } of HOSTS) {
    test(`${name}: a session started from a frozen one keeps that boundary, even with its own set, and says where it came from`, () => {
      const inner = path.join(folderA, 'inner');
      fs.mkdirSync(inner);
      const launchers = [[codexShell, 'CODEX_SESSION_ID'], ...(name === 'Codex' ? [[claudeShell, 'CLAUDE_CODE_SESSION_ID'] as const] : [])] as const;
      for (const [launcher, inherited] of launchers) {
        const from = { [inherited]: A };
        write(['set', folderA], launcher(A));
        expect(edit(B, path.join(folderA, 'x'), from)).toBe('allow');
        const refused = edit(B, path.join(folderB, 'x'), from);
        expect(refused).toMatch(/^deny: .* is outside the freeze boundary/);
        expect(refused).toMatch(/the session that started this one set this boundary: run \/unfreeze there, or delete /i);
        expect(refused).toContain(own(A));

        write(['set', folderB], launcher(B));
        for (const folder of [folderA, folderB]) expect(edit(B, path.join(folder, 'x'), from)).toMatch(/^deny: /);
        write(['set', inner], launcher(B));
        expect(edit(B, path.join(inner, 'x'), from)).toBe('allow');
        expect(edit(B, path.join(folderA, 'x'), from)).toMatch(/^deny: /);

        write(['clear'], launcher(A));
        write(['clear'], launcher(B));
        expect(edit(B, path.join(folderB, 'x'), from)).toBe('allow');
      }
    });
  }

  test('/freeze run where one tool was started from the other holds there, beside any boundary of the two sessions', () => {
    const inner = path.join(folderA, 'inner');
    fs.mkdirSync(inner);
    const both = { ...claudeShell(A), ...codexShell(B) };
    for (const [host, id, inherited, outer] of [
      [HOSTS[1], B, { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: A }, claudeShell(A)],
      [HOSTS[0], A, { CODEX_THREAD_ID: B, CODEX_SESSION_ID: B }, codexShell(B)],
    ] as const) {
      const nested = (file: string) => host.edit(id, file, inherited);
      for (const earlier of [outer, host.shell(id)]) {
        write(['set', folderA], earlier);
        expect(write(['set', inner], both)).toContain('FREEZE_SCOPE=shared');
        expect(nested(path.join(inner, 'x'))).toBe('allow');
        expect(nested(path.join(folderA, 'x'))).toMatch(/^deny: .* is outside the freeze boundary/);
        write(['set', folderB], both);
        expect(nested(path.join(folderB, 'x'))).toMatch(/^deny: .* is outside the freeze boundary/);
        write(['clear'], both);
        expect(nested(path.join(folderA, 'x'))).toBe('allow');
        write(['clear'], earlier);
      }
    }
  });

  test('a session folder that is not a folder refuses the edit in both tools', () => {
    fs.writeFileSync(sessions(), '');
    for (const { name, edit } of HOSTS) expect({ name, out: edit(A, path.join(folderA, 'x')) }).toEqual({ name, out: expect.stringMatching(/^deny: \[freeze\] Blocked: /) });
  });

  test('the boundary is shared whenever the tool does not name one session', () => {
    const unsure: Record<string, string>[] = [
      {},
      { CLAUDECODE: '1' },
      { CODEX_THREAD_ID: B },
      { ...claudeShell(A), ...codexShell(B) },
      { ...claudeShell(A), CODEX_THREAD_ID: B },
      { CLAUDECODE: '1', ...codexShell(B) },
      claudeShell('../../etc'),
      claudeShell('short'),
      codexShell(`${B}\n`),
    ];
    for (const tool of unsure) {
      expect({ tool, out: write(['set', folderA], tool) }).toEqual({ tool, out: expect.stringContaining('FREEZE_SCOPE=shared') });
      expect({ tool, sessions: fs.existsSync(sessions()), shared: fs.existsSync(shared()) }).toEqual({ tool, sessions: false, shared: true });
      write(['clear'], tool);
      expect(fs.existsSync(shared())).toBe(false);
    }
  });

  test('/unfreeze without a session id leaves session boundaries alone and says so', () => {
    write(['set', folderA], claudeShell(A));
    expect(write(['clear'])).toContain(`1 boundary file(s) that belong to one session each were left in ${sessions()}`);
    expect(fs.existsSync(own(A))).toBe(true);
  });

  test('a run-owned boundary is kept per session and released by its token from anywhere', () => {
    const token = /FREEZE_OWNER=([a-f0-9]{32})/.exec(write(['acquire', folderA], claudeShell(A)))![1];
    expect(write(['acquire', folderB], claudeShell(A))).toContain('FREEZE_PRESERVED');
    write(['set', folderB], claudeShell(B));
    expect(write(['release', token])).toContain('FREEZE_RELEASED');
    expect({ a: fs.existsSync(own(A)), b: fs.existsSync(own(B)) }).toEqual({ a: false, b: true });
    write(['set', folderB]);
    expect(write(['acquire', folderA], claudeShell(A))).toContain('FREEZE_PRESERVED');
  });
});
