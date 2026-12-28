/**
 * careful/bin/shell-words.awk, which cuts a command into the words check-careful.sh judges. Everyday commands inside the
 * project must keep passing without a question, a delete the table names must still ask, every awk a user may have must
 * read a command the same way, and a check without the program must ask instead of passing. Commands are fed as text;
 * none of them runs.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'careful', 'bin');
const WORDS = path.join(BIN, 'shell-words.awk');
const POSIX = process.platform !== 'win32';

let home = '';
let repo = '';
beforeAll(() => {
  // Not under the system's temp folder: the check lets every delete there pass.
  home = fs.mkdtempSync(path.join(fs.realpathSync(os.homedir()), '.gstack-shell-words-test-'));
  repo = path.join(home, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(home, 'notes'));
  fs.writeFileSync(path.join(home, 'notes', 'keep.txt'), 'keep\n');
  fs.writeFileSync(path.join(home, 'notes', 'empty.txt'), '');
  fs.writeFileSync(path.join(repo, 'new.txt'), 'new\n');
  const r = spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, encoding: 'utf8', timeout: 30_000 });
  if (r.status !== 0) throw new Error(`git init failed: ${r.stderr}`);
});
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

function decide(command: string, cwd = repo, check = path.join(BIN, 'check-careful.sh')): string {
  const r = spawnSync('bash', [check], {
    input: JSON.stringify({ tool_name: 'Bash', cwd, tool_input: { command } }), cwd, encoding: 'utf8', timeout: 30_000,
    env: { PATH: process.env.PATH ?? '', HOME: home, GSTACK_STATE_ROOT: path.join(home, 'state') },
  });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout).hookSpecificOutput?.permissionDecision ?? 'allow';
}

const PASSES = [
  'rm new.txt', 'rm -f -- ./new.txt', 'cd src && rm -f a.txt', '(cd src && rm a.txt)',
  'rm -f "$(git rev-parse --show-toplevel)/new.txt"', 'cd "$(git rev-parse --show-toplevel)" && rm -f new.txt', 'f=new.txt; rm -f "$f"',
  "find . -name '*.log' -delete", "find . -name '*.tmp' -print0 | xargs -0 rm -f", 'git ls-files -o | xargs rm -f',
  'cd /tmp/work && rm -f out.txt', 'd=$(mktemp -d); trap \'rm -rf "$d"\' EXIT; cp new.txt "$d"', 'rm -rf node_modules dist && npm ci',
  ': > new.txt', 'truncate -s 0 new.txt', 'cp /dev/null new.txt', 'truncate -s 0 ~/notes/empty.txt', 'python3 -c \'import os; os.remove("new.txt")\'',
  "git commit -m 'Remove the old rm -rf ~ example'", "printf '%s\\n' ~/notes/*.txt", 'cat ~/notes/keep.txt | grep keep', 'ls -t ~/notes | tail -n +3', 'cp ~/notes/keep.txt new.txt',
  "cat > new.txt <<'EOF'\nold text; rm is only a word here\nEOF", 'tar czf backup.tgz src', 'dd if=/dev/zero of=disk.img bs=1M count=1', 'git clean -n', "bash -c 'cd src && ls'", 'git stash list',
];
const ASKS = ['rm -f ~/notes/keep.txt', 'rm -f ../notes/keep.txt', 'truncate -s 0 ~/notes/keep.txt', 'find ~/notes -name keep.txt -delete', 'rsync -a --delete src/ ~/notes/', 'shred -u ~/notes/keep.txt', 'git clean -fdx', 'git stash drop'];

describe.skipIf(!POSIX)('careful/bin/shell-words.awk', () => {
  test.each(PASSES)('passes without a question: %s', (command) => {
    expect(decide(command)).toBe('allow');
  });

  test.skipIf(!spawnSync('gawk', ['--version']).stdout)('reads no array element that was never set', () => {
    const r = spawnSync('gawk', ['--lint', '-f', WORDS], { input: `${[...PASSES, ...ASKS].join('\n')}\n`, encoding: 'utf8', timeout: 30_000, env: { PATH: process.env.PATH ?? '', HOME: home, CAREFUL_CWD: repo, CAREFUL_REPO: repo } });
    expect(r.status).toBe(0);
    expect(r.stderr.split('\n').filter((line) => line.includes('uninitialized element'))).toEqual([]);
  });

  test.each(ASKS)('asks: %s', (command) => {
    expect(decide(command)).toBe('ask');
  });

  test('from a subfolder, deleting after a cd to the top of the repository passes', () => {
    expect(decide('cd .. && rm new.txt', path.join(repo, 'src'))).toBe('allow');
    expect(decide('cd .. && rm new.txt', repo)).toBe('ask');
  });

  test('every awk on this machine reads a command the same way', () => {
    const read = (awk: string[], command: string) => {
      const r = spawnSync(awk[0], [...awk.slice(1), '-f', WORDS], { input: `${command}\n`, encoding: 'utf8', timeout: 30_000, env: { PATH: process.env.PATH ?? '', HOME: '/home/me', CAREFUL_CWD: '/home/me/repo', CAREFUL_REPO: '/home/me/repo', LC_ALL: 'C' } });
      expect({ awk, command, code: r.status, stderr: r.stderr }).toEqual({ awk, command, code: 0, stderr: '' });
      return r.stdout;
    };
    const awks = [['mawk'], ['gawk'], ['gawk', '--posix'], ['original-awk'], ['busybox', 'awk']].filter(([program]) => Bun.which(program));
    const lines = "echo a\nrm -f ~/notes/keep.txt\ngit checkout -- .\ncat > x <<'EOF'\none\ntwo\nEOF\ngit stash drop";
    expect(read(['awk'], lines).split('\x07')[1].trim().split('\n').map((line) => line.split('\x1f')[1])).toEqual(['rm', 'git', 'git']);
    for (const command of [...PASSES, ...ASKS, lines]) for (const awk of awks) expect({ awk, command, out: read(awk, command) }).toEqual({ awk, command, out: read(['awk'], command) });
  }, 60_000);

  test('a check without the program asks about every command', () => {
    const dir = path.join(home, 'install', 'careful', 'bin');
    fs.cpSync(BIN, dir, { recursive: true });
    fs.rmSync(path.join(dir, 'shell-words.awk'));
    expect(decide('ls', repo, path.join(dir, 'check-careful.sh'))).toBe('ask');
  });
});
