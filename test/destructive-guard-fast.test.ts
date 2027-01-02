/**
 * bin/gstack-guard-fast.sh, the step the destructive-command hooks take before they start Bun when destructive_guard
 * is at wipes, its default:
 *
 *   - it refuses a wipe and passes everything else without starting Bun, which is most of what a check costs;
 *   - the answer is the one the hook gives without that step (generated commands go through both);
 *   - careful/bin/hook-fields.awk reads a payload exactly as lib/hook-payload.ts does, or leaves it alone;
 *   - whatever the step leaves alone still reaches the Bun hook, with its stdin whole.
 *
 * GSTACK_HOOK_FUZZ_N raises the number of generated commands; GSTACK_HOOK_FUZZ_ORACLE names another checkout whose
 * hooks are the reference (for comparing a branch against main).
 */
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { hookFields, parseHookPayload } from '../lib/hook-payload';
import { generateCommands, seeded } from './helpers/hook-fuzz';

const ROOT = path.resolve(import.meta.dir, '..');
const FIELDS = path.join(ROOT, 'careful', 'bin', 'hook-fields.awk');
const FUZZ_N = Number(process.env.GSTACK_HOOK_FUZZ_N ?? 80);
const HOSTS = [
  { host: 'claude', rel: 'hosts/claude/hooks/destructive-guard-hook', id: 'CLAUDE_CODE_SESSION_ID' },
  { host: 'codex', rel: 'hosts/codex/hooks/codex-destructive-guard-hook', id: 'CODEX_SESSION_ID' },
] as const;
setDefaultTimeout(120_000);

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-guard-fast-')));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

/** A checkout with its own copy of the hooks: ./setup may have saved a working Bun in this one's .gstack-bun-path. */
function checkout(name: string, from = ROOT, dropped: string[] = []): string {
  const dir = path.join(base, name);
  for (const rel of ['hosts/claude/hooks', 'hosts/codex/hooks']) fs.cpSync(path.join(from, rel), path.join(dir, rel), { recursive: true });
  for (const rel of ['lib', 'careful/bin', 'bin']) {
    fs.mkdirSync(path.join(dir, rel), { recursive: true });
    for (const file of fs.readdirSync(path.join(from, rel))) {
      if (!dropped.includes(file)) fs.symlinkSync(path.join(from, rel, file), path.join(dir, rel, file));
    }
  }
  return dir;
}
function fakeBun(name: string, body: string): string {
  const dir = path.join(base, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'bun'), `#!${Bun.which('bash')}\n${body}\n`, { mode: 0o755 });
  return `${dir}${path.delimiter}${process.env.PATH ?? ''}`;
}
const NEW = checkout('new');
const REFERENCE = process.env.GSTACK_HOOK_FUZZ_ORACLE
  ? checkout('reference', path.resolve(process.env.GSTACK_HOOK_FUZZ_ORACLE))
  : checkout('reference', ROOT, ['gstack-guard-fast.sh']);
const used = path.join(base, 'bun-used');
const COUNTED = fakeBun('counted', `echo x >> '${used}'\nexec '${process.execPath}' "$@"`);

let home = '', state = '', proj = '', n = 0;
beforeEach(() => {
  const dir = path.join(base, `case-${n++}`);
  home = path.join(dir, 'home'); state = path.join(dir, 'state'); proj = path.join(dir, 'proj');
  for (const d of [home, state, proj]) fs.mkdirSync(d, { recursive: true });
  fs.rmSync(used, { force: true });
});

const SESSION = 'a3b1c2d4-0000-4000-8000-000000000001';
const payload = (command: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({ session_id: SESSION, hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: proj, tool_input: { command, description: 'x' }, ...over });
const environment = (env: Record<string, string> = {}) => ({ PATH: COUNTED, HOME: home, GSTACK_STATE_ROOT: state, ...env });
function hook(rel: string, input: string | Uint8Array, env: Record<string, string> = {}, root = NEW): string {
  const r = spawnSync(Bun.which('bash')!, [path.join(root, rel)], { cwd: proj, input, encoding: 'utf8', timeout: 30_000, env: environment(env) });
  expect(r.status).toBe(0);
  return r.stdout;
}
function answer(out: string): string {
  try {
    const j = JSON.parse(out.trim() || '{}');
    return j.hookSpecificOutput?.permissionDecision ?? (j.systemMessage ? 'warn' : 'runs');
  } catch {
    return out;
  }
}
const bunRan = () => fs.existsSync(used);

const WIPES = [
  'rm -rf ~', 'rm -rf /', 'rm -rf "$HOME"/*', 'cd ~ && rm -rf *', "rm -rf '/etc'", 'sudo rm -rf ~/Documents', 'dd if=/dev/zero of=/dev/sda', 'r""m -rf ~', '\\rm\t-rf ~', 'bash -c "rm -rf ~"',
  'cat <<E | bash\nrm -rf ~\nE', `echo "caf\u00e9 \u{1F600}\u2028" && rm -rf ~`, `echo ${'x'.repeat(3000)}\nrm -rf ~`, `cat > a <<'E'\n${'say "hi" \\n\n'.repeat(1500)}E\nrm -rf ~\n\n`,
];
const ORDINARY = ['ls -la', 'git status', 'git reset --hard', 'rm -rf build', 'git commit -m "a \\"b\\" c"', 'for f in *.ts; do wc -l "$f"; done', 'echo "rm -rf build"', `python3 - <<'E'\n${'print("x\\n")\n'.repeat(700)}E`];

describe.skipIf(process.platform === 'win32')('the default check', () => {
  for (const { host, rel } of HOSTS) {
    test(`${host}: refuses a wipe and passes every other command without starting Bun`, () => {
      expect(WIPES.map((c) => `${answer(hook(rel, payload(c)))}: ${c}`)).toEqual(WIPES.map((c) => `deny: ${c}`));
      expect(ORDINARY.map((c) => hook(rel, payload(c)))).toEqual(ORDINARY.map(() => (host === 'codex' ? '' : '{}\n')));
      expect(bunRan()).toBe(false);
    });
  }
});

describe.skipIf(process.platform === 'win32')('the answer without Bun', () => {
  for (const [i, { host, rel }] of HOSTS.entries()) {
    test(`${host}: is the Bun hook's, for generated commands and for wipes in many shapes`, async () => {
      const commands = [...WIPES, ...ORDINARY, ...generateCommands(FUZZ_N, 20270102 + i, WIPES)];
      const run = async (root: string, command: string) => {
        const p = Bun.spawn([Bun.which('bash')!, path.join(root, rel)], { cwd: proj, env: environment({ PATH: process.env.PATH ?? '' }), stdin: new TextEncoder().encode(payload(command)), stdout: 'pipe', stderr: 'ignore' });
        const out = await new Response(p.stdout).text();
        return { code: await p.exited, out };
      };
      const different: unknown[] = [];
      let next = 0;
      await Promise.all(Array.from({ length: 4 }, async () => {
        while (next < commands.length) {
          const command = commands[next++];
          const [now, before] = [await run(NEW, command), await run(REFERENCE, command)];
          if (now.code !== before.code || now.out !== before.out) different.push({ command, now, before });
        }
      }));
      expect(different).toEqual([]);
    }, 120_000 + FUZZ_N * 1000);
  }
});

describe.skipIf(process.platform === 'win32')('hook-fields.awk', () => {
  const NONE = 'left alone';
  const read = (input: string | Uint8Array): string => {
    const r = spawnSync('awk', ['-f', FIELDS], { input, encoding: 'utf8', timeout: 30_000, env: { PATH: process.env.PATH ?? '', LC_ALL: 'C' } });
    if (r.status !== 0) expect({ input, status: r.status, out: r.stdout }).toEqual({ input, status: 3, out: '' });
    return r.status === 0 ? r.stdout.slice(r.stdout.indexOf('\n') + 1) : NONE;
  };
  const wanted = (input: string | Uint8Array): string => {
    const p = parseHookPayload(typeof input === 'string' ? new TextEncoder().encode(input) : input);
    return (p && hookFields(p, ['command'])?.frame) ?? NONE;
  };

  test('reads what a host sends exactly as the Bun hook does', () => {
    const rand = seeded(20270103);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
    const PIECES = ['a', ' ', '"', '\\', '\n', '\t', '\r', '\b', '\f', '/', '\u0001', '\u001b', '\u007f', '\u00e9', '\u{1F600}', '\u2028', '{', '}', '[', ']', ':', ',', '\\n', '\\"', '\\u0041', 'rm -rf ~', "'", '$(', '%s', '&', '\\\\'];
    for (let i = 0; i < 150; i++) {
      const word = () => Array.from({ length: Math.floor(rand() * 12) }, () => pick(PIECES)).join('');
      const raw = JSON.stringify({ [word() || 'k']: [word(), 1.5e3, null, { command: word() }], session_id: SESSION, tool_name: pick(['Bash', 'PowerShell', 'a\nb']), cwd: `/${word()}`, tool_input: { description: word(), command: `x${word()}`, timeout: 5 }, last: {} }, null, pick([undefined, 2, '\t']));
      expect({ raw, out: read(raw) }).toEqual({ raw, out: wanted(raw) });
    }
  });

  test('reads a long payload quickly', () => {
    const long = (fill: string, times: number) => payload('rm -rf ~', { tool_input: { command: `rm -rf ~ # ${fill.repeat(times)}x${'\n'.repeat(times / 2)}`, description: `${fill.repeat(times / 2)}x` } });
    for (const raw of [long('\\', 16_000), long('"', 16_000), long('\u0001', 6_000), long('\u00e9\n', 14_000), long('/\t', 12_000)]) {
      const started = Date.now();
      expect(read(raw) === wanted(raw)).toBe(true);
      expect(Date.now() - started).toBeLessThan(1500);
    }
  });

  test('leaves alone whatever it could read differently', () => {
    const ok = '{"tool_name":"Bash","tool_input":{"command":"ls"}}';
    expect(read(ok)).toBe(wanted(ok));
    const odd = [
      '', ' ', 'null', '[]', '"x"', '5', ok.slice(0, -1), ok + '}', ok + ok, `\ufeff${ok}`, `[${ok}]`, ok.replace('{"tool_name"', "{'tool_name'"), ok.replace(':', '::'), ok.replace(',', ',,'), ok.replace('"ls"', '"ls",'), ok.replace('"ls"', '"l\ns"'),
      ok.replace('"ls"', '"\\x41"'), ok.replace('"ls"', '"\\u00"'), ok.replace('"ls"', '"\\ud800"'), ok.replace('"ls"', '"\\u0000"'), ok.replace('"ls"', '"ls\\"'), ok.replace('"ls"', 'ls'), ok.replace('"ls"', '5'), ok.replace('"ls"', '""'), ok.replace('"ls"', '["ls"]'),
      ok.replace('"ls"', '"ls","command":"rm -rf ~"'), ok.replace('"ls"', '"ls","comm\\u0061nd":"rm -rf ~"'), ok.replace('"Bash"', '"Bash","tool_input":{"command":"rm -rf ~"}'), ok.replace('"Bash"', '01'), ok.replace('"Bash"', '"Bash","n":1.'), ok.replace('"Bash"', '"Bash","n":truefalse'),
      ok.replace('"Bash"', `"Bash","n":${'['.repeat(70)}${']'.repeat(70)}`),
    ];
    for (const raw of odd) expect({ raw, out: read(raw) }).toEqual({ raw, out: NONE });
    for (const bad of [[0xff], [0xc0, 0xaf], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80], [0xe2, 0x82]]) {
      expect(read(Buffer.concat([Buffer.from(ok.slice(0, -4)), Buffer.from(bad), Buffer.from('"}}')]))).toBe(NONE);
    }
  });
});

describe.skipIf(process.platform === 'win32')('what goes on to the Bun hook', () => {
  for (const { host, rel, id } of HOSTS) {
    const blocked = host === 'codex' ? 'deny' : 'ask';
    const env = { GSTACK_SESSION_KIND: 'interactive' };

    test(`${host}: every check on, by the setting or by /careful in this session`, () => {
      expect([answer(hook(rel, payload('git reset --hard'), env)), bunRan()]).toEqual(['runs', false]);
      expect(answer(hook(rel, payload('git reset --hard'), { ...env, GSTACK_DESTRUCTIVE_GUARD: 'on' }))).toBe(blocked);
      fs.writeFileSync(path.join(state, 'config.yaml'), 'destructive_guard: on\n');
      expect(answer(hook(rel, payload('git reset --hard'), env))).toBe(blocked);
      fs.rmSync(path.join(state, 'config.yaml'));
      expect(answer(hook(rel, payload('bash ~/.claude/skills/careful/bin/careful-session.sh on'), env))).toBe('runs');
      expect(fs.existsSync(path.join(state, 'careful-sessions', SESSION))).toBe(true);
      expect(answer(hook(rel, payload('git reset --hard'), env))).toBe(blocked);
      expect(answer(hook(rel, payload('git reset --hard', { session_id: 'another-session' }), env))).toBe('runs');
      expect(answer(hook(rel, payload('git reset --hard', { session_id: 'another-session' }), { ...env, [id]: SESSION }))).toBe(blocked);
    });

    test(`${host}: a rule from careful-patterns.txt, a payload the awk reader leaves alone, and a long one`, () => {
      fs.writeFileSync(path.join(state, 'careful-patterns.txt'), 'deploy-prod\n');
      expect(answer(hook(rel, payload('./deploy-prod now'), env))).toBe(blocked);
      expect(bunRan()).toBe(true);
      const twice = payload('ls').replace('"description"', '"command":"rm -rf ~","description"');
      for (const [input, want] of [[twice, 'deny'], [payload(`echo ${'x'.repeat(150_000)}\nrm -rf ~`), 'deny'], [payload('rm -rf ~').replace('rm', '\\u0072m'), 'deny'], [payload('rm -rf ~').replace('"x"', '"\0"'), 'runs'], ['', 'runs'], ['{', 'runs']] as const) {
        expect([input.slice(0, 200), answer(hook(rel, input, env)), hook(rel, input, env)]).toEqual([input.slice(0, 200), want, hook(rel, input, env, REFERENCE)]);
      }
    });

    test(`${host}: a setting, a folder or a tool that Bash and Bun read differently`, () => {
      const mark = (root: string) => { fs.mkdirSync(path.join(root, 'careful-sessions'), { recursive: true }); fs.writeFileSync(path.join(root, 'careful-sessions', SESSION), ''); };
      expect(answer(hook(rel, payload('git reset --hard'), { ...env, GSTACK_DESTRUCTIVE_GUARD: 'on\u00a0' }))).toBe(blocked);
      fs.writeFileSync(path.join(state, 'config.yaml'), 'destructive_guard: \u00a0on\n');
      expect(answer(hook(rel, payload('git reset --hard'), env))).toBe(blocked);
      fs.writeFileSync(path.join(state, 'config.yaml'), 'destructive_guard: on\n\0destructive_guard: wipes\n');
      expect(answer(hook(rel, payload('git reset --hard'), env))).toBe(blocked);
      fs.rmSync(path.join(state, 'config.yaml'));
      const other = path.join(path.dirname(state), 'other');
      mark(other);
      expect(answer(hook(rel, payload('git reset --hard'), { ...env, GSTACK_STATE_ROOT: `${other}/missing/..` }))).toBe(blocked);
      mark(path.join(proj, 'here'));
      expect(answer(hook(rel, payload('git reset --hard'), { ...env, GSTACK_STATE_ROOT: 'here' }))).toBe(blocked);
      const tools = path.join(path.dirname(state), 'tools');
      fs.mkdirSync(tools);
      for (const body of ['exit 127', 'echo broken; exit 1']) {
        fs.writeFileSync(path.join(tools, 'tr'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
        expect([body, answer(hook(rel, payload('rm -rf ~'), { ...env, PATH: `${tools}${path.delimiter}${COUNTED}` }))]).toEqual([body, 'deny']);
      }
    });

    test(`${host}: a step that is missing or broken, as in a half-finished upgrade`, () => {
      const old = fs.readFileSync(path.join(ROOT, 'bin/gstack-state-root.sh'), 'utf8').replaceAll('gstack_config_select', 'gstack_config_select_later');
      const parts = { 'bin/gstack-guard-fast.sh': ['', 'if\n', 'return 1\n'], 'careful/bin/hook-fields.awk': ['', '\n', 'BEGIN { exit 3 }\n', 'BEGIN { print "x" }\n'], 'bin/gstack-state-root.sh': [old] };
      let i = 0;
      for (const [file, bodies] of Object.entries(parts)) for (const body of [null, ...bodies]) {
        const root = checkout(`broken-${host}-${i++}`, ROOT, [path.basename(file)]);
        if (body !== null) fs.writeFileSync(path.join(root, file), body);
        const answers = ['rm -rf ~', 'rm -rf build'].map((c) => answer(hook(rel, payload(c), env, root)));
        fs.mkdirSync(path.join(state, 'careful-sessions'));
        fs.writeFileSync(path.join(state, 'careful-sessions', SESSION), '');
        answers.push(answer(hook(rel, payload('git reset --hard'), env, root)));
        fs.rmSync(path.join(state, 'careful-sessions'), { recursive: true });
        fs.writeFileSync(path.join(state, 'config.yaml'), 'destructive_guard: on\n');
        answers.push(answer(hook(rel, payload('git reset --hard'), env, root)));
        fs.rmSync(path.join(state, 'config.yaml'));
        expect([file, body, ...answers]).toEqual([file, body, 'deny', 'runs', blocked, blocked]);
      }
    });
  }

  test('a payload that arrives in pieces is read to its end', async () => {
    const p = Bun.spawn([Bun.which('bash')!, path.join(NEW, HOSTS[0].rel)], { cwd: proj, env: environment(), stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
    const raw = payload('rm -rf ~');
    p.stdin.write(raw.slice(0, 40));
    await p.stdin.flush();
    await Bun.sleep(300);
    p.stdin.write(raw.slice(40));
    p.stdin.end();
    expect(answer(await new Response(p.stdout).text())).toBe('deny');
  });
});
