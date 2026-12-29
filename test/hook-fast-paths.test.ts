/**
 * The safety hooks' shortcuts must never change an answer. careful/bin/check-careful.sh stays the only place a
 * destructive command is asked about or blocked, and freeze/bin/check-freeze.sh the only place an edit is blocked:
 *
 *   - lib/careful-prefilter.ts passes a command only when check-careful.sh has nothing to say about it (generated
 *     commands are replayed through both, and every rule is shown to be needed by removing it);
 *   - lib/hook-payload.ts hands the shell checks the same fields their python3 reader extracts;
 *   - hook-extract.sh's quote-only JSON encoder prints what python3 prints;
 *   - check-freeze.sh gives the same output with its helper (hosts/claude/hooks/freeze-precheck) as without it.
 *
 * GSTACK_HOOK_FUZZ_N raises the number of generated cases; GSTACK_HOOK_FUZZ_ORACLE names another checkout whose
 * shell checks are the reference (for comparing a branch against main).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ASK_NOTE } from '../hosts/claude/hooks/destructive-guard-hook.ts';
import { freezePrecheck, plainlyInside } from '../hosts/claude/hooks/freeze-precheck.ts';
import { CHECK_CAREFUL_SHA256, HOOK_EXTRACT_SHA256, PREFILTER_RULES, SHELL_WORDS_SHA256, carefulFastAllow, commandIsPlainReadOnly } from '../lib/careful-prefilter';
import { HOOK_FIELDS_ENV, HOOK_FIELDS_FLAG, hookFields, parseHookPayload } from '../lib/hook-payload';
import { EDGE_COMMANDS, PREFILTER_MUTANTS, generateCommands, generateFreezeCases, makeFreezeLayout, type FreezeLayout } from './helpers/hook-fuzz';

const ROOT = path.resolve(import.meta.dir, '..');
const ORACLE_ROOT = process.env.GSTACK_HOOK_FUZZ_ORACLE ? path.resolve(process.env.GSTACK_HOOK_FUZZ_ORACLE) : ROOT;
const FUZZ_N = Number(process.env.GSTACK_HOOK_FUZZ_N ?? 160);
const SEED = 20261207;
const CHECK = path.join(ROOT, 'careful', 'bin', 'check-careful.sh');
const EXTRACT = path.join(ROOT, 'careful', 'bin', 'hook-extract.sh');
const SHIM = path.join(ROOT, 'hosts', 'claude', 'hooks', 'destructive-guard-hook');
const POSIX = process.platform !== 'win32';
const bytes = (s: string) => new TextEncoder().encode(s);

let base = '';
let state = '';
let repo = '';
beforeAll(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-hook-fast-')));
  state = path.join(base, 'state');
  repo = path.join(base, 'repo');
  fs.mkdirSync(state);
  fs.mkdirSync(repo);
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=gstack-test', '-c', 'user.email=gstack-test@example.com', ...args], { cwd: repo, encoding: 'utf8', timeout: 30_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  };
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), 'x\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  fs.appendFileSync(path.join(repo, 'README.md'), 'edit\n');
  fs.writeFileSync(path.join(repo, 'scratch.txt'), 'new\n');
});
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

const env = (root = state, extra: Record<string, string> = {}) => ({ PATH: process.env.PATH ?? '', HOME: root, GSTACK_STATE_ROOT: root, GSTACK_DESTRUCTIVE_GUARD: 'on', GIT_CEILING_DIRECTORIES: base, ...extra });
const bashPayload = (command: string, tool = 'Bash') => JSON.stringify({ session_id: 's', hook_event_name: 'PreToolUse', tool_name: tool, cwd: repo, tool_input: { command } });
const runSync = (argv: string[], input: string, cwd = repo, e: Record<string, string> = env()) => {
  const r = spawnSync(argv[0], argv.slice(1), { input, cwd, env: e, encoding: 'utf8', timeout: 30_000 });
  return { out: r.stdout ?? '', code: r.status };
};
async function runAsync(argv: string[], input: string, cwd: string, e: Record<string, string>): Promise<{ out: string; code: number }> {
  const p = Bun.spawn(argv, { cwd, env: e, stdin: bytes(input), stdout: 'pipe', stderr: 'ignore' });
  const out = await new Response(p.stdout).text();
  return { out, code: await p.exited };
}
async function pool<T>(items: readonly T[], fn: (item: T, i: number) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < items.length) { const i = next++; await fn(items[i], i); }
  }));
}
const verdict = (out: string): string => JSON.parse(out.trim() || '{}').hookSpecificOutput?.permissionDecision ?? 'allow';
const oracle = async (command: string, root = state) => verdict((await runAsync(['bash', path.join(ORACLE_ROOT, 'careful', 'bin', 'check-careful.sh')], bashPayload(command), repo, env(root))).out);
const fastAllow = (command: string, root = state, rules = PREFILTER_RULES, tool = 'Bash') => {
  const payload = parseHookPayload(bytes(bashPayload(command, tool)));
  return payload !== null && carefulFastAllow(payload, ROOT, env(root), process.platform, rules);
};

describe.skipIf(!POSIX)('hook payload fields', () => {
  const EXTRACT_DRIVER = `. "$1"; [ "$2" = framed ] && GSTACK_HOOK_FRAMED=1; shift 2; INPUT=$(cat); if gstack_hook_extract_tool "$INPUT" "$@"; then printf '%s|%s|%s|%s.' "$GSTACK_HOOK_TOOL" "$GSTACK_HOOK_CWD" "$GSTACK_HOOK_FIELD" "$GSTACK_HOOK_VALUE"; else printf 'RC1'; fi`;
  const extract = (input: string, mode: 'json' | 'framed', fields: string[], e = env()) => runSync(['bash', '-c', EXTRACT_DRIVER, 'driver', EXTRACT, mode, ...fields], input, repo, e).out;

  test('the frame carries exactly what the python3 reader extracts', () => {
    const payloads: unknown[] = [
      { tool_name: 'Bash', cwd: '/w', tool_input: { command: 'git commit -m "wip" && rm -rf /' } },
      { tool_name: 'Bash', tool_input: { command: 'echo one\necho two\n\n' } },
      { tool_name: 'Bash', tool_input: { command: 'printf "caf\u00e9 \u{1F600} tab\there" | cat' } },
      { tool_name: 'Edit\nWrite', cwd: 'a\nb', tool_input: { file_path: '/tmp/a b/c\n' } },
      { tool_name: 'NotebookEdit', tool_input: { file_path: '', notebook_path: '/tmp/n.ipynb' } },
      { tool_name: 7, cwd: null, tool_input: { command: 'ls' } },
      { tool_name: 'Bash', tool_input: 'not an object' },
      { tool_name: 'Bash', tool_input: { command: 5, file_path: ['x'] } },
      { tool_name: 'Bash', tool_input: { command: 'ends with a dot.' } },
      { tool_name: 'PowerShell', tool_input: { command: 'Remove-Item -Recurse C:\\proj\r\n' } },
      {},
    ];
    for (const payload of payloads) {
      for (const fields of [['command'], ['file_path', 'notebook_path']]) {
        const json = JSON.stringify(payload);
        const parsed = parseHookPayload(bytes(json));
        const framed = parsed ? hookFields(parsed, fields) : null;
        expect(framed).not.toBeNull();
        expect({ json, fields, out: extract(framed!.frame, 'framed', fields) }).toEqual({ json, fields, out: extract(json, 'json', fields) });
      }
    }
  });

  test('a payload python3 would read differently is left for the shell check to read', () => {
    const big = JSON.stringify({ tool_input: { command: 'x'.repeat(1024 * 1024) } });
    const deep = `{"tool_input":{"command":"ls"},"x":${'['.repeat(70)}${']'.repeat(70)}}`;
    for (const raw of ['', 'not json', '[]', 'null', '"text"', '5', '\ufeff{}', '{"a":"\u0000"}'.replace('\\u0000', '\0'), big, deep]) expect(parseHookPayload(bytes(raw))).toBeNull();
    expect(parseHookPayload(new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]))).toBeNull();
    const lone = parseHookPayload(bytes('{"tool_input":{"command":"echo \\ud800"}}'));
    expect(lone).not.toBeNull();
    expect(hookFields(lone!, ['command'])).toBeNull();
    expect(hookFields(parseHookPayload(bytes('{"tool_input":{"command":"a\\u0000b"}}'))!, ['command'])).toBeNull();
    expect(parseHookPayload(bytes('{"tool_input":{"command":"a","command":"b"}}'))?.input.command).toBe('b');
  });

  test('only a complete frame for the asked fields is read, and only when the calling script asks for frames', () => {
    const good = hookFields(parseHookPayload(bytes(bashPayload('rm -rf /var/data')))!, ['command'])!.frame;
    expect(extract(good, 'framed', ['command'])).toBe(`Bash|${repo}|command|rm -rf /var/data.`);
    const bad = [good.slice(0, -1), good.replace('gstack-hook-fields-v1 command', 'gstack-hook-fields-v1 file_path'), good.replace('\ncommand\n', '\nfile_path\n'), good.replace('\ncommand\n', '\n\n'), 'gstack-hook-fields-v1 command\nBash\n.', bashPayload('ls')];
    for (const frame of bad) expect({ frame, out: extract(frame, 'framed', ['command']) }).toEqual({ frame, out: 'RC1' });
    expect(extract(good, 'framed', ['file_path', 'notebook_path'])).toBe('RC1');
    expect(extract(good, 'json', ['command'])).toBe('RC1');
    expect(extract(good, 'json', ['command'], env(state, { GSTACK_HOOK_FRAMED: '1' }))).toBe('RC1');
  });

  test('check-careful.sh takes parsed fields only after its flag, beside the JSON on stdin, and answers as it answers the JSON alone', () => {
    for (const command of ['rm -rf /var/data', 'rm -rf /', 'git status | head', 'echo "caf\u00e9" && git push --force origin main']) {
      const frame = hookFields(parseHookPayload(bytes(bashPayload(command)))!, ['command'])!.frame;
      const fromJson = runSync(['bash', CHECK], bashPayload(command));
      expect(runSync(['bash', CHECK, HOOK_FIELDS_FLAG], bashPayload(command), repo, env(state, { [HOOK_FIELDS_ENV]: frame }))).toEqual(fromJson);
      expect(runSync(['bash', CHECK], bashPayload(command), repo, env(state, { [HOOK_FIELDS_ENV]: 'gstack-hook-fields-v1 command\nBash\n\ncommand\nls.' }))).toEqual(fromJson);
      expect(verdict(runSync(['bash', CHECK], frame).out)).toBe('ask');
      expect(runSync(['bash', CHECK], bashPayload(command), repo, env(state, { GSTACK_HOOK_FRAMED: '1' }))).toEqual(fromJson);
      for (const fields of ['', 'not fields', 'gstack-hook-fields-v1 file_path notebook_path\nEdit\n\nfile_path\n/etc/hosts.', 'gstack-hook-fields-v1 command\nBash\n\nfile_path\nls.', bashPayload('ls')]) {
        expect({ fields, ...runSync(['bash', CHECK, HOOK_FIELDS_FLAG], bashPayload(command), repo, env(state, { [HOOK_FIELDS_ENV]: fields })) }).toEqual({ fields, ...fromJson });
      }
    }
    const spoof = 'gstack-hook-fields-v1 command\nBash\n\n\n.';
    expect(runSync(['bash', CHECK], spoof).out).toContain('Could not parse the tool payload');
    expect(runSync(['bash', CHECK, HOOK_FIELDS_FLAG], spoof).out).toContain('Could not parse the tool payload');
  });
});

describe.skipIf(!POSIX)('hook JSON string encoder', () => {
  const ENCODE_DRIVER = '. "$1"; gstack_hook_json_string "$2"';
  const stubs = () => {
    const dir = fs.mkdtempSync(path.join(base, 'stubs-'));
    for (const name of ['python3', 'node', 'bun']) fs.writeFileSync(path.join(dir, name), `#!/bin/sh\necho started >> "${dir}/started"\nexit 1\n`, { mode: 0o755 });
    return dir;
  };
  const encode = (text: string, pathDirs: string) => runSync(['bash', '-c', ENCODE_DRIVER, 'driver', EXTRACT, text], '', repo, env(state, { PATH: pathDirs })).out;

  test('plain text is quoted without starting a parser, byte for byte what JSON.stringify prints', () => {
    const dir = stubs();
    const plain = ['', 'careful', 'rm_recursive', "[careful] Destructive: recursive delete (rm -r). This permanently removes files; it can't be undone.", '[freeze] Blocked: Edit file_path /a/b c/d.txt is outside the freeze boundary (/a/b). 100% a=b+c @x, y:z'];
    for (const text of plain) expect(encode(text, `${dir}:/usr/bin:/bin`)).toBe(JSON.stringify(text));
    expect(fs.existsSync(path.join(dir, 'started'))).toBe(false);
  });

  test('any other character is escaped without starting a parser', () => {
    const others = ['say "hi"', 'back\\slash', 'two\nlines', 'tab\there', 'caf\u00e9', 'bell\u0007', 'del\u007f', 'dollar $x', 'tick `x`', 'star *', 'amp &', 'lt <', 'gt >', 'pipe |', 'semi; ok', 'hash #', 'bang !', 'brace {', 'tilde ~', 'caret ^', 'question?'];
    for (const text of others) expect({ text, parsed: JSON.parse(encode(text, process.env.PATH ?? '')) }).toEqual({ text, parsed: text });
    for (const text of ['say "hi"', 'two\nlines', 'caf\u00e9', 'question?', 'star *']) {
      const dir = stubs();
      expect({ text, parsed: JSON.parse(encode(text, `${dir}:/usr/bin:/bin`)) }).toEqual({ text, parsed: text });
      expect({ text, started: fs.existsSync(path.join(dir, 'started')) }).toEqual({ text, started: false });
    }
  });

  test('with no parser on PATH the whole text is still there', () => {
    const dir = fs.mkdtempSync(path.join(base, 'noparser-'));
    for (const tool of ['tr', 'cat']) fs.symlinkSync(Bun.which(tool)!, path.join(dir, tool));
    const out = runSync([Bun.which('bash')!, '-c', ENCODE_DRIVER, 'driver', EXTRACT, '[careful] plain (text), "caf\u00e9"'], '', repo, env(state, { PATH: dir })).out;
    expect(JSON.parse(out)).toBe('[careful] plain (text), "caf\u00e9"');
  });
});

describe.skipIf(!POSIX)('destructive-command prefilter', () => {
  test('the rules were checked against this check-careful.sh', () => {
    const actual = createHash('sha256').update(fs.readFileSync(CHECK)).digest('hex');
    if (actual !== CHECK_CAREFUL_SHA256) {
      throw new Error(`careful/bin/check-careful.sh changed (sha256 ${actual}), so the prefilter now passes nothing. Re-check PREFILTER_RULES in lib/careful-prefilter.ts against the script, add the new rule's words to test/helpers/hook-fuzz.ts, then set CHECK_CAREFUL_SHA256 to that value.`);
    }
  });

  test('the command text never reaches a process argument, and the check unsets the fields before it starts anything', () => {
    const real = Bun.which('bash')!;
    const dir = fs.mkdtempSync(path.join(base, 'argv-'));
    const log = path.join(dir, 'argv.log');
    fs.writeFileSync(path.join(dir, 'bash'), `#!${real}\nprintf '%s\\0' "$0" "$@" >> "$GSTACK_TEST_ARGV_LOG"\nexec "$GSTACK_TEST_REAL_BASH" "$@"\n`, { mode: 0o755 });
    const e = env(state, { GSTACK_SESSION_KIND: 'interactive', PATH: `${dir}:${process.env.PATH ?? ''}`, GSTACK_TEST_ARGV_LOG: log, GSTACK_TEST_REAL_BASH: real });
    for (const command of ['rm -rf /var/data-TOKEN-4f9c2e', 'git push --force origin TOKEN-4f9c2e', 'echo TOKEN-4f9c2e | head']) {
      const r = runSync(['bash', SHIM], bashPayload(command), repo, e);
      expect({ command, out: r.out.replace(` ${ASK_NOTE}`, '') }).toEqual({ command, out: runSync(['bash', CHECK], bashPayload(command)).out });
    }
    const argv = fs.readFileSync(log, 'utf8');
    expect(argv).toContain(HOOK_FIELDS_FLAG);
    expect(argv).not.toContain('TOKEN-4f9c2e');
    const lines = fs.readFileSync(CHECK, 'utf8').split('\n');
    const read = lines.findIndex(line => line.includes('_HOOK_FIELDS="${GSTACK_HOOK_FIELDS_V1:-}"'));
    expect(read).toBeGreaterThan(-1);
    const unset = lines.indexOf('unset GSTACK_HOOK_FIELDS_V1');
    expect(lines.slice(read + 1, unset).map(line => line.trim())).toEqual(['--wipes-only) _WIPES=1 ;;', 'esac', 'done']);
    expect(lines.slice(0, unset).some(line => /^\s*[^#\s].*\$\(|^\s*(python3|node|git|find)\b/.test(line) && !/^\s*(INPUT=\$\(cat\)|_HOOK_DIR=)/.test(line))).toBe(false);
  });

  test('the prefilter was checked against this hook-extract.sh', () => {
    const actual = createHash('sha256').update(fs.readFileSync(EXTRACT)).digest('hex');
    if (actual !== HOOK_EXTRACT_SHA256) {
      throw new Error(`careful/bin/hook-extract.sh changed (sha256 ${actual}), so the prefilter now passes nothing. Check that check-careful.sh still loads it and that its fields reader still reads what lib/hook-payload.ts writes, then set HOOK_EXTRACT_SHA256 in lib/careful-prefilter.ts to that value.`);
    }
  });

  test('the prefilter was checked against this shell-words.awk', () => {
    const actual = createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'careful/bin/shell-words.awk'))).digest('hex');
    if (actual !== SHELL_WORDS_SHA256) {
      throw new Error(`careful/bin/shell-words.awk changed (sha256 ${actual}), so the prefilter now passes nothing. Re-check PREFILTER_RULES in lib/careful-prefilter.ts against it, add a new kind of command's words to test/helpers/hook-fuzz.ts, then set SHELL_WORDS_SHA256 to that value.`);
    }
  });

  test('older scripts under the new hook still read the JSON and give their own answer', () => {
    const python = Bun.which('python3');
    const tree = (older?: 'check' | 'extract') => {
      const root = fs.mkdtempSync(path.join(base, 'pair-'));
      for (const dir of ['hosts/claude/hooks', 'careful/bin', 'bin']) fs.mkdirSync(path.join(root, dir), { recursive: true });
      for (const rel of ['hosts/claude/hooks/destructive-guard-hook', 'hosts/claude/hooks/destructive-guard-hook.ts', 'hosts/claude/hooks/spawn-bin.ts', 'bin/gstack-state-root.sh', ...fs.readdirSync(path.join(ROOT, 'careful/bin')).map(f => `careful/bin/${f}`)]) {
        fs.copyFileSync(path.join(ROOT, rel), path.join(root, rel));
      }
      fs.symlinkSync(path.join(ROOT, 'lib'), path.join(root, 'lib'));
      if (older === 'check') {
        const file = path.join(root, 'careful/bin/check-careful.sh');
        const text = fs.readFileSync(file, 'utf8');
        const flagLine = '    --hook-fields-v1) _HOOK_FIELDS="${GSTACK_HOOK_FIELDS_V1:-}" ;;\n';
        expect(text).toContain(flagLine);
        fs.writeFileSync(file, text.replace(flagLine, ''));
      }
      if (older === 'extract') {
        fs.appendFileSync(path.join(root, 'careful/bin/hook-extract.sh'), '\neval "_newer_$(declare -f gstack_hook_extract_tool)"\ngstack_hook_extract_tool() { GSTACK_HOOK_FRAMED=0; _newer_gstack_hook_extract_tool "$@"; }\n');
      }
      return root;
    };
    for (const older of [undefined, 'check', 'extract'] as const) {
      const root = tree(older);
      const counted = fs.mkdtempSync(path.join(base, 'counted-python-'));
      const started = path.join(counted, 'started');
      if (python) fs.writeFileSync(path.join(counted, 'python3'), '#!/bin/sh\necho x >> "$GSTACK_TEST_STARTED"\nexec "$GSTACK_TEST_PYTHON" "$@"\n', { mode: 0o755 });
      const e = env(state, { GSTACK_SESSION_KIND: 'interactive', PATH: `${counted}:${process.env.PATH ?? ''}`, GSTACK_TEST_STARTED: started, GSTACK_TEST_PYTHON: python ?? '' });
      for (const [command, want] of [['rm -rf /var/data', 'ask'], ['rm -rf /', 'deny'], ['git status | head', 'allow'], ['git status', 'allow']] as const) {
        const r = runSync(['bash', path.join(root, 'hosts/claude/hooks/destructive-guard-hook')], bashPayload(command), repo, e);
        expect({ older, command, verdict: verdict(r.out), parsed: !r.out.includes('Could not parse') }).toEqual({ older, command, verdict: want, parsed: true });
      }
      if (python) expect({ older, pythonStarted: fs.existsSync(started) }).toEqual({ older, pythonStarted: older !== undefined });
      expect({ older, lineBreaksOnly: runSync(['bash', path.join(root, 'hosts/claude/hooks/destructive-guard-hook')], bashPayload('\n'), repo, e).out.trim() }).toEqual({ older, lineBreaksOnly: '{}' });
      expect({ older, fast: carefulFastAllow(parseHookPayload(bytes(bashPayload('git status')))!, root, env()) }).toEqual({ older, fast: older === undefined });
    }
  }, 60_000);

  test('passes plain read-only commands and nothing with syntax, another program or a scanned word', () => {
    const passed = ['git status', 'git diff --stat main', 'git log --oneline -n 5', 'ls -la src/lib', 'cat README.md', 'grep -rn TODO src', 'pwd', 'wc -l package.json', 'git  status', 'rg --files lib', 'echo done'];
    const refused = [
      '', ' ', 'git', 'git push', 'git -C /x status', 'git status; ls', 'git status && ls', 'git status | head', 'ls > out.txt', 'ls $HOME', 'ls ~', 'ls *.ts', 'echo "x"', "echo 'x'", 'ls \\rm', 'ls\nrm -rf /', 'ls\trm',
      'git status\n', 'FOO=1 ls', '/bin/ls', 'npm test', 'sudo ls', 'env ls', 'bash -c ls', 'eval ls', 'exec ls', 'rm -rf /', 'ls rm -rf /', 'ls a/rm', 'ls x:-rm', 'ls RM', 'git log git push -f origin main',
      'git show /usr/bin/git reset --hard', 'ls shred x', 'ls unlink x', 'ls wipefs -a', 'ls psql DROP TABLE users', 'ls kubectl delete pod', 'ls terraform destroy', 'ls docker system prune', 'ls cmd /c rd /s x',
      'rg --pre=python3 x', 'git grep -Ovim x', 'git diff --output=/tmp/x', 'git log --ext-diff', 'caf\u00e9', `ls ${'x'.repeat(1100)}`,
    ];
    for (const command of passed) expect({ command, pass: commandIsPlainReadOnly(command) }).toEqual({ command, pass: true });
    for (const command of refused) expect({ command, pass: commandIsPlainReadOnly(command) }).toEqual({ command, pass: false });
    for (const command of passed) expect({ command, fast: fastAllow(command) }).toEqual({ command, fast: true });
  });

  test('passes nothing for another tool, on Windows, with a project rule file, an odd state root or a changed install', () => {
    expect(fastAllow('git status', state, PREFILTER_RULES, 'PowerShell')).toBe(false);
    expect(fastAllow('git status', state, PREFILTER_RULES, '')).toBe(false);
    const payload = parseHookPayload(bytes(bashPayload('git status')))!;
    expect(carefulFastAllow(payload, ROOT, env(), 'win32')).toBe(false);
    const withFile = (rel: string) => {
      const root = fs.mkdtempSync(path.join(base, 'rules-'));
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), '^git status$\n');
      return root;
    };
    for (const rel of ['careful-patterns.txt', 'projects/app/careful-patterns.txt', 'projects/.hidden/careful-patterns.txt', 'projects/careful-patterns.txt']) expect({ rel, fast: fastAllow('git status', withFile(rel)) }).toEqual({ rel, fast: false });
    const linked = fs.mkdtempSync(path.join(base, 'rules-'));
    fs.symlinkSync('/nonexistent', path.join(linked, 'careful-patterns.txt'));
    expect(fastAllow('git status', linked)).toBe(false);
    expect(carefulFastAllow(payload, ROOT, { ...env(), GSTACK_STATE_ROOT: `${state}/caf\u00e9` })).toBe(false);
    expect(carefulFastAllow(payload, ROOT, { ...env(), GSTACK_STATE_ROOT: `${state}\nx` })).toBe(false);
    expect(carefulFastAllow(payload, ROOT, { ...env(), GSTACK_STATE_ROOT: 'relative/root' })).toBe(false);
    expect(carefulFastAllow(payload, ROOT, { ...env(), CLAUDE_PLUGIN_ROOT: 'gstac\u212a' })).toBe(false);
    expect(carefulFastAllow(payload, ROOT, { ...env(), PATH: '/nonexistent' })).toBe(false);
    const bunOnly = fs.mkdtempSync(path.join(base, 'bunonly-'));
    for (const tool of ['cat', 'tr', 'awk', 'grep']) fs.symlinkSync(Bun.which(tool)!, path.join(bunOnly, tool));
    expect(carefulFastAllow(payload, ROOT, { ...env(), PATH: bunOnly })).toBe(false);
    fs.symlinkSync(process.execPath, path.join(bunOnly, 'bun'));
    expect(carefulFastAllow(payload, ROOT, { ...env(), PATH: bunOnly })).toBe(true);
    const copy = fs.mkdtempSync(path.join(base, 'install-'));
    for (const rel of ['careful/bin/check-careful.sh', 'careful/bin/hook-extract.sh', 'careful/bin/shell-words.awk', 'bin/gstack-state-root.sh']) {
      fs.mkdirSync(path.dirname(path.join(copy, rel)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, rel), path.join(copy, rel));
    }
    expect(carefulFastAllow(payload, copy, env())).toBe(true);
    fs.appendFileSync(path.join(copy, 'careful/bin/check-careful.sh'), '# a later rule\n');
    expect(carefulFastAllow(payload, copy, env())).toBe(false);
    fs.copyFileSync(CHECK, path.join(copy, 'careful/bin/check-careful.sh'));
    fs.rmSync(path.join(copy, 'careful/bin/shell-words.awk'));
    expect(carefulFastAllow(payload, copy, env())).toBe(false);
    fs.copyFileSync(path.join(ROOT, 'careful/bin/shell-words.awk'), path.join(copy, 'careful/bin/shell-words.awk'));
    const helper = path.join(copy, 'careful/bin/hook-extract.sh');
    fs.appendFileSync(helper, '# a local edit\n');
    expect(carefulFastAllow(payload, copy, env())).toBe(false);
    fs.rmSync(helper);
    expect(spawnSync('mkfifo', [helper], { timeout: 10_000 }).status).toBe(0);
    expect(carefulFastAllow(payload, copy, env())).toBe(false);
    fs.rmSync(helper);
    fs.copyFileSync(EXTRACT, helper);
    expect(carefulFastAllow(payload, copy, env())).toBe(true);
    if (process.getuid?.() !== 0) {
      for (const rel of ['careful/bin/hook-extract.sh', 'bin/gstack-state-root.sh']) {
        fs.chmodSync(path.join(copy, rel), 0o000);
        expect({ unreadable: rel, fast: carefulFastAllow(payload, copy, env()) }).toEqual({ unreadable: rel, fast: false });
        fs.chmodSync(path.join(copy, rel), 0o644);
      }
    }
    fs.rmSync(path.join(copy, 'bin/gstack-state-root.sh'));
    expect(carefulFastAllow(payload, copy, env())).toBe(false);
  });

  test('the hook prints check-careful.sh\'s own answer for passed and checked commands alike', () => {
    for (const command of ['git status', 'ls -la', 'git status | head', 'rm -rf /', 'ls rm -rf /', ...EDGE_COMMANDS]) {
      const direct = runSync(['bash', CHECK], bashPayload(command));
      expect(direct.code).toBe(0);
      expect(direct.out.trim()).not.toBe('');
      expect({ command, out: runSync(['bash', SHIM], bashPayload(command), repo, env(state, { GSTACK_SESSION_KIND: 'interactive' })).out.replace(` ${ASK_NOTE}`, '') }).toEqual({ command, out: direct.out });
    }
    const rules = fs.mkdtempSync(path.join(base, 'rules-'));
    fs.writeFileSync(path.join(rules, 'careful-patterns.txt'), '^git status$\n');
    const r = runSync(['bash', SHIM], bashPayload('git status'), repo, env(rules, { GSTACK_SESSION_KIND: 'interactive' }));
    expect(verdict(r.out)).toBe('ask');
    expect(r.out).toContain('Project rule matched');
  });

  test('never passes a generated command that check-careful.sh asks about or blocks', async () => {
    const corpus = fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'careful', 'geva-560-synthetic.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line).command as string);
    const commands = [...new Set([...corpus, ...generateCommands(FUZZ_N, SEED, corpus)])];
    const passedButStopped: string[] = [];
    let passed = 0;
    let stopped = 0;
    await pool(commands, async (command) => {
      const answer = await oracle(command);
      const fast = fastAllow(command);
      if (fast) passed++;
      if (answer !== 'allow') stopped++;
      if (fast && answer !== 'allow') passedButStopped.push(`${command} => ${answer}`);
    });
    expect(passedButStopped).toEqual([]);
    expect(passed).toBeGreaterThan(20);
    expect(stopped).toBeGreaterThan(40);
  }, 300_000);

  test('every rule is needed: without it a command check-careful.sh stops would pass', async () => {
    const survivors: string[] = [];
    await pool(PREFILTER_MUTANTS, async (mutant) => {
      let root = state;
      if (mutant.projectRule) {
        root = fs.mkdtempSync(path.join(base, 'mutant-'));
        fs.writeFileSync(path.join(root, 'careful-patterns.txt'), `${mutant.projectRule}\n`);
      }
      const answer = await oracle(mutant.killer, root);
      if (fastAllow(mutant.killer, root) || !fastAllow(mutant.killer, root, mutant.rules) || answer === 'allow') survivors.push(`${mutant.name}: ${mutant.killer} => ${answer}`);
    });
    expect(survivors).toEqual([]);
    expect(PREFILTER_MUTANTS.length).toBe(7 + PREFILTER_RULES.scanWords.length + PREFILTER_RULES.needles.length + 1);
  }, 120_000);
});

describe.skipIf(!POSIX)('freeze helper', () => {
  const FREEZE = path.join(ROOT, 'freeze', 'bin', 'check-freeze.sh');
  let layout: FreezeLayout;
  let shellOnly = '';
  beforeAll(() => {
    layout = makeFreezeLayout(fs.mkdtempSync(path.join(base, 'freeze-')));
    shellOnly = fs.mkdtempSync(path.join(base, 'shell-only-'));
    for (const rel of ['freeze/bin/check-freeze.sh', 'careful/bin/hook-extract.sh', 'bin/gstack-state-root.sh']) {
      const from = path.join(ORACLE_ROOT, rel);
      fs.mkdirSync(path.dirname(path.join(shellOnly, rel)), { recursive: true });
      fs.copyFileSync(from, path.join(shellOnly, rel));
    }
  });
  const stateWith = (content: string) => {
    const dir = fs.mkdtempSync(path.join(base, 'fz-state-'));
    fs.writeFileSync(path.join(dir, 'freeze-dir.txt'), content);
    return dir;
  };
  const edit = (file: string) => JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: file } });

  test('"inside" is said only for a path with no link, no dots and no odd character, inside the boundary', () => {
    const { frozen, outside, linkToFrozen } = layout;
    for (const file of [`${frozen}/a.txt`, `${frozen}/new/dir/f.txt`, `${frozen}/sp ace/f`, frozen, `${frozen}/sub/deep`]) expect({ file, inside: plainlyInside(file, frozen) }).toEqual({ file, inside: true });
    const no = [
      `${outside}/b.txt`, `${frozen}-sibling/a.txt`, `${frozen}/link-out/b.txt`, `${frozen}/link-in/deep/y`, `${frozen}/file-link-out`, `${frozen}/loop/x`, `${frozen}/sub/../a.txt`, `${frozen}/./a.txt`, `${frozen}//a.txt`,
      `${frozen}/a.txt/`, `${linkToFrozen}/a.txt`, 'a.txt', '~/a.txt', `${frozen}/caf\u00e9`, `${frozen}/a\nb`, `${frozen}/back\\slash`, `${frozen}/${'x/'.repeat(2100)}f`, 'C:\\frozen\\a.txt', '',
    ];
    for (const file of no) expect({ file, inside: plainlyInside(file, frozen) }).toEqual({ file, inside: false });
    for (const boundary of [linkToFrozen, `${frozen}/`, `${frozen}/sub/..`, `${frozen}/link-in`, '/', '', 'frozen']) expect({ boundary, inside: plainlyInside(`${frozen}/sub/deep/x`, boundary) }).toEqual({ boundary, inside: false });
  });

  test('the helper prints a verdict line and the fields, or nothing it cannot stand behind', () => {
    const { frozen } = layout;
    expect(freezePrecheck(bytes(edit(`${frozen}/a.txt`)), frozen)).toBe(`gstack-freeze-pre-v1 inside\ngstack-hook-fields-v1 file_path notebook_path\nEdit\n\nfile_path\n${frozen}/a.txt.`);
    expect(freezePrecheck(bytes(edit('/etc/hosts')), frozen)).toBe('gstack-freeze-pre-v1 unknown\ngstack-hook-fields-v1 file_path notebook_path\nEdit\n\nfile_path\n/etc/hosts.');
    expect(freezePrecheck(bytes(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } })), frozen)).toBe('gstack-freeze-pre-v1 unknown\ngstack-hook-fields-v1 file_path notebook_path\nBash\n\n\n.');
    expect(freezePrecheck(bytes('not json'), frozen)).toBeNull();
    expect(freezePrecheck(bytes(edit(`${frozen}/a.txt`)), frozen, 'win32')).toBeNull();
  });

  test('check-freeze.sh answers every generated edit the same with the helper as without it', async () => {
    const cases = generateFreezeCases(Math.max(60, Math.floor(FUZZ_N / 2)), SEED + 1, layout);
    const diffs: unknown[] = [];
    const seen: Record<string, number> = {};
    let shortcuts = 0;
    await pool(cases, async (c) => {
      const e = (root: string) => ({ PATH: process.env.PATH ?? '', HOME: layout.base, GSTACK_STATE_ROOT: root });
      const without = await runAsync(['bash', path.join(shellOnly, 'freeze', 'bin', 'check-freeze.sh')], c.payload, c.cwd, e(stateWith(c.stateFile)));
      const withHelper = await runAsync(['bash', FREEZE], c.payload, c.cwd, e(stateWith(c.stateFile)));
      if (without.out !== withHelper.out || without.code !== withHelper.code) diffs.push({ case: c, without, withHelper });
      const kind = without.out.includes('"deny"') ? 'deny' : 'allow';
      seen[kind] = (seen[kind] ?? 0) + 1;
      if (freezePrecheck(bytes(`${c.payload}\n`), c.stateFile.split('\n')[0])?.startsWith('gstack-freeze-pre-v1 inside')) shortcuts++;
    });
    expect(diffs).toEqual([]);
    expect(seen.deny).toBeGreaterThan(10);
    expect(seen.allow).toBeGreaterThan(10);
    expect(shortcuts).toBeGreaterThan(3);
  }, 300_000);

  test.skipIf(process.platform === 'win32')('with a boundary set the helper is what reads the payload: python3 never starts, for an allow or a block', () => {
    const { frozen } = layout;
    const dir = fs.mkdtempSync(path.join(base, 'counted-python-'));
    const started = path.join(dir, 'started');
    fs.writeFileSync(path.join(dir, 'python3'), '#!/bin/sh\necho x >> "$GSTACK_TEST_STARTED"\nexit 1\n', { mode: 0o755 });
    const env = { PATH: `${dir}:${process.env.PATH ?? ''}`, HOME: layout.base, GSTACK_STATE_ROOT: stateWith(`${frozen}\n`), GSTACK_TEST_STARTED: started };
    expect(runSync(['bash', FREEZE], edit(`${frozen}/a.txt`), frozen, env).out.trim()).toBe('{}');
    expect(verdict(runSync(['bash', FREEZE], edit('/etc/hosts'), frozen, env).out)).toBe('deny');
    expect(fs.existsSync(started)).toBe(false);
    expect(fs.readFileSync(FREEZE, 'utf8').split('\n').filter(line => !/^\s*#/.test(line)).join('\n')).not.toMatch(/\.ts\b/);
  });

  test('a boundary saved in a Windows shape never takes the shortcut: the shell walk answers as it did', () => {
    const answers = (root: string, boundary: string, file: string) => runSync(['bash', path.join(root, 'freeze', 'bin', 'check-freeze.sh')], edit(file), layout.frozen, { PATH: process.env.PATH ?? '', HOME: layout.base, GSTACK_STATE_ROOT: stateWith(`${boundary}\n`) });
    for (const [boundary, file] of [['C:\\frozen.', '/c/frozen./a.txt'], ['C:/frozen.', '/c/frozen./a.txt'], ['C:\\a b .\\x', '/c/a b ./x/f'], ['C:\\frozen', '/c/frozen/a.txt'], ['C:\\frozen', '/c/frozen./a.txt']]) {
      const without = answers(shellOnly, boundary, file);
      expect({ boundary, file, ...answers(ROOT, boundary, file) }).toEqual({ boundary, file, ...without });
      if (boundary.includes('.')) expect({ boundary, file, verdict: verdict(without.out) }).toEqual({ boundary, file, verdict: 'deny' });
    }
  });

  test('a helper that lies cannot open the boundary, and a broken one leaves the shell walk in charge', () => {
    const { frozen } = layout;
    const root = stateWith(`${frozen}\n`);
    const fakeBun = (script: string) => {
      const dir = fs.mkdtempSync(path.join(base, 'fake-bun-'));
      fs.writeFileSync(path.join(dir, 'bun'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      return { PATH: `${dir}:${process.env.PATH ?? ''}`, HOME: layout.base, GSTACK_STATE_ROOT: root };
    };
    const honest = runSync(['bash', FREEZE], edit('/etc/hosts'), frozen, { PATH: process.env.PATH ?? '', HOME: layout.base, GSTACK_STATE_ROOT: root });
    expect(verdict(honest.out)).toBe('deny');
    const lies = [
      "printf 'gstack-freeze-pre-v1 inside\\ngstack-hook-fields-v1 file_path notebook_path\\nEdit\\n\\nfile_path\\n/etc/hosts.\\n'",
      "printf '{}\\n'",
      "printf 'gstack-freeze-pre-v1 inside\\n'",
      "printf 'gstack-freeze-pre-v1 inside\\ngstack-hook-fields-v1 file_path notebook_path\\nEdit\\n\\n\\n.\\n'; exit 1",
      'exit 0',
      'exit 3',
      'kill -9 $$',
    ];
    for (const script of lies) expect({ script, out: runSync(['bash', FREEZE], edit('/etc/hosts'), frozen, fakeBun(script)).out }).toEqual({ script, out: honest.out });
    const inside = runSync(['bash', FREEZE], edit(`${frozen}/a.txt`), frozen, fakeBun('exit 3'));
    expect(inside.out.trim()).toBe('{}');
  });
});
