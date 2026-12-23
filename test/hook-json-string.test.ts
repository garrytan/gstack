/**
 * /freeze, /careful and /guard refuse an edit or a command with JSON the host has to be able to read, or it goes
 * through. The text is escaped by bash alone (gstack_hook_json_string in careful/bin/hook-extract.sh), so nothing else
 * can spoil it. macOS runs this file on its own bash 3.2.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const EXTRACT = path.join(ROOT, 'careful/bin/hook-extract.sh');
const FREEZE = path.join(ROOT, 'freeze/bin/check-freeze.sh');
const CAREFUL = path.join(ROOT, 'careful/bin/check-careful.sh');
const SHELLS = [...new Set(['/bin/bash', Bun.which('bash') ?? '/bin/bash'].filter(file => fs.existsSync(file)).map(file => fs.realpathSync(file)))];

setDefaultTimeout(60_000);

let tmp = '';
let frozen = '';
beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-hook-json-')));
  frozen = path.join(tmp, 'src');
  for (const dir of ['src', 'state', 'home']) fs.mkdirSync(path.join(tmp, dir));
  fs.writeFileSync(path.join(tmp, 'state', 'freeze-dir.txt'), `${frozen}/\n`);
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** Encodes the bytes of `text`, read from a file so any byte but NUL gets through. */
function encode(shell: string, text: Buffer): Buffer {
  const file = path.join(tmp, 'text');
  fs.writeFileSync(file, text);
  const r = spawnSync(shell, ['-euc', '. "$1"; t="$(cat "$2"; printf x)"; gstack_hook_json_string "${t%x}"', 'x', EXTRACT, file], { timeout: 20_000 });
  expect(r.stderr.toString()).toBe('');
  expect(r.status).toBe(0);
  return r.stdout;
}
const strict = (bytes: Buffer) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));

function broken(body: string): string {
  const dir = fs.mkdtempSync(path.join(tmp, 'broken-'));
  for (const name of ['python3', 'node', 'bun']) fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return dir;
}

/** python3 (and node, bun) that read the payload properly but print `body` when asked to write JSON. */
function brokenWriter(body: string): string {
  const real = Bun.which('python3') ?? Bun.which('node')!;
  const dir = fs.mkdtempSync(path.join(tmp, 'writer-'));
  const name = path.basename(real).startsWith('node') ? 'node' : 'python3';
  for (const tool of ['python3', 'node', 'bun']) {
    const script = tool === name
      ? `#!/bin/sh\ncase "$*" in *json.dumps*|*JSON.stringify*) ${body} ;; esac\nexec '${real}' "$@"\n`
      : '#!/bin/sh\nexit 1\n';
    fs.writeFileSync(path.join(dir, tool), script, { mode: 0o755 });
  }
  return dir;
}

function refusal(script: string, input: object, PATH: string, cwd = tmp) {
  const r = spawnSync('bash', [script], {
    cwd, input: JSON.stringify(input), timeout: 20_000,
    env: { PATH, HOME: path.join(tmp, 'home'), GSTACK_STATE_ROOT: path.join(tmp, 'state'), GSTACK_HOME: path.join(tmp, 'state') },
  });
  expect(r.status).toBe(0);
  return strict(r.stdout).hookSpecificOutput;
}

describe.skipIf(process.platform === 'win32')('JSON for a refusal, written by bash alone', () => {
  for (const shell of SHELLS) {
    test(`${shell}: every character comes back as it went in`, () => {
      const texts = ['say "hi"', 'back\\slash', '\\', '"', '\\"&\\&', 'a&b\\u12', 'two\nlines\n', 'caf\u00e9 \u65e5\u672c \u{1F600}', 'c1 \u0080\u009f \u2028', '* ? [a] $(x) `y` ${z} %s',
        String.fromCharCode(...Array.from({ length: 127 }, (_, i) => i + 1)), `${'x'.repeat(127)}\u00e9${'y'.repeat(126)}\\"${'\u{1F600}'.repeat(70)}`];
      for (const text of texts) expect({ text, back: strict(encode(shell, Buffer.from(text))) }).toEqual({ text, back: text });
    });

    test(`${shell}: bytes that are not UTF-8 become ?, and the rest stays`, () => {
      const cases: Array<[number[], string]> = [[[0xff, 0xfe], '??'], [[0xc0, 0xaf], '??'], [[0xed, 0xa0, 0x80], '???'], [[0xe2, 0x82], '??'], [[0xf4, 0x90, 0x80, 0x80], '????']];
      for (const [bytes, shown] of cases) {
        expect(strict(encode(shell, Buffer.concat([Buffer.from('/a "'), Buffer.from(bytes), Buffer.from('"\n')])))).toBe(`/a "${shown}"\n`);
      }
    });

    test(`${shell}: long text that needs escaping everywhere takes far less than the host's 10 seconds`, () => {
      const text = '/\u00e9"\\'.repeat(2500);
      const started = Date.now();
      expect(strict(encode(shell, Buffer.from(text)))).toBe(text);
      expect(strict(encode(shell, Buffer.from('\n'.repeat(400_000))))).toBe(`${'\n'.repeat(20_000)} (cut)`);
      expect(Date.now() - started).toBeLessThan(5_000); // gstack-timing-ok: the host drops a hook after 10 seconds and lets the edit through
    });
  }

  test('/freeze refuses an edit outside the boundary, whatever python3, node and bun print', () => {
    const outside = [path.join(tmp, 'caf\u00e9.txt'), path.join(tmp, 'say "hi"\\.txt'), path.join(tmp, 'plain.txt')];
    for (const body of ['exit 0', 'echo Python 3.12; exit 0', 'echo partial; exit 1', 'sleep 30']) {
      const PATH = `${brokenWriter(body)}:${process.env.PATH}`;
      for (const file_path of outside) {
        const out = refusal(FREEZE, { tool_name: 'Edit', tool_input: { file_path } }, PATH);
        expect({ body, decision: out.permissionDecision }).toEqual({ body, decision: 'deny' });
        expect(out.permissionDecisionReason).toContain(`Edit file_path ${file_path} is outside the freeze boundary (${frozen})`);
      }
      expect(refusal(FREEZE, { tool_name: 'Edit', tool_input: { file_path: path.join(frozen, 'caf\u00e9.txt') } }, PATH)).toBeUndefined();
    }
    for (const body of ['exit 0', 'echo Python 3.12']) {
      expect(refusal(FREEZE, { tool_name: 'Edit', tool_input: { file_path: outside[0] } }, `${broken(body)}:${process.env.PATH}`).permissionDecision).toBe('deny');
    }
  });

  test.skipIf(process.platform === 'darwin')('/freeze refuses a link whose target is not UTF-8', () => {
    const link = path.join(frozen, 'link');
    fs.symlinkSync(Buffer.concat([Buffer.from(`${tmp}/out-`), Buffer.from([0xff])]), link);
    const out = refusal(FREEZE, { tool_name: 'Write', tool_input: { file_path: link } }, process.env.PATH!);
    expect(out.permissionDecision).toBe('deny');
    expect(out.permissionDecisionReason).toContain(`(lands at ${tmp}/out-?)`);
  });

  test('/careful refuses a force-push to a default branch with an accented name', () => {
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo);
    const git = (...args: string[]) => expect(spawnSync('git', args, { cwd: repo, timeout: 20_000 }).status).toBe(0);
    git('init', '-q', '-b', 'feature');
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/versi\u00f3n');
    for (const body of ['exit 0', 'echo Python 3.12; exit 0', 'echo partial; exit 1']) {
      const out = refusal(CAREFUL, { tool_name: 'Bash', tool_input: { command: 'git push --force origin versi\u00f3n' } }, `${brokenWriter(body)}:${process.env.PATH}`, repo);
      expect(out.permissionDecision).toBe('deny');
      expect(out.permissionDecisionReason).toContain('versi\u00f3n');
    }
  });
});
