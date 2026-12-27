/**
 * /careful and text that is only searched for (#5700). grep 'rm -rf ~' notes.md looks for words and deletes nothing,
 * so careful/bin/check-careful.sh no longer reads the quoted pattern of a search as a command.
 *
 * Letting text past a check that stops deletes is only right when bash can't end up running it. So most of this file is
 * what must keep its answer: pipes into a shell, xargs, $( ), find -exec, redirects, a second command, options whose
 * value runs. The last test generates command lines, runs every one of them in bash with a harmless stand-in for rm,
 * and fails if bash ran the searched-for text on a line that passes only because its pattern was taken out.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { seeded } from './helpers/hook-fuzz';

const ROOT = path.resolve(import.meta.dir, '..');
const CHECK = path.join(ROOT, 'careful', 'bin', 'check-careful.sh');
const MASK = path.join(ROOT, 'careful', 'bin', 'mask-search-pattern.awk');
const POSIX = process.platform !== 'win32';

let base = '';
let repo = '';
let bin = '';
let state = '';
/** The same check without mask-search-pattern.awk, which is how it answered before. */
let before = '';
/** What the generated lines search for and what notes.md holds. The folder does not exist, and rm is a stand-in. */
const TEXT = 'rm -rf /var/gstack-5700-no-such-folder';
beforeAll(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-careful-search-')));
  repo = path.join(base, 'repo');
  bin = path.join(base, 'bin');
  state = path.join(base, 'state');
  for (const d of [repo, bin, state]) fs.mkdirSync(d);
  const old = path.join(base, 'old');
  before = path.join(old, 'careful', 'bin', 'check-careful.sh');
  fs.mkdirSync(path.join(old, 'bin'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'careful', 'bin'), path.dirname(before), { recursive: true });
  fs.rmSync(path.join(path.dirname(before), 'mask-search-pattern.awk'));
  fs.copyFileSync(path.join(ROOT, 'bin', 'gstack-state-root.sh'), path.join(old, 'bin', 'gstack-state-root.sh'));
  fs.writeFileSync(path.join(repo, 'notes.md'), `${TEXT}\n`);
  fs.writeFileSync(path.join(repo, '--pre=sh'), '');
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=gstack-test', '-c', 'user.email=gstack-test@example.com', ...args], { cwd: repo, encoding: 'utf8', timeout: 30_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  };
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(bin, 'rm'), '#!/bin/sh\necho ran >> "$RAN"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'sudo'), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'rg'), '#!/bin/sh\nfor a in "$@"; do case "$a" in --) break ;; --pre=*) "${a#--pre=}" notes.md ;; esac; done\nexec grep -rh "$@" .\n', { mode: 0o755 });
});
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

const checkEnv = (extra: Record<string, string> = {}) => ({ PATH: process.env.PATH ?? '', HOME: state, GSTACK_STATE_ROOT: state, GIT_CEILING_DIRECTORIES: base, ...extra });
function decision(command: string, tool = 'Bash', extra: Record<string, string> = {}): string {
  const r = spawnSync('bash', [CHECK], { input: JSON.stringify({ tool_name: tool, cwd: repo, tool_input: { command } }), cwd: repo, env: checkEnv(extra), encoding: 'utf8', timeout: 30_000 });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout).hookSpecificOutput?.permissionDecision ?? 'allow';
}
/** The command with its patterns replaced, or null when the program leaves it alone. */
function masked(command: string): string | null {
  const r = spawnSync('awk', ['-f', MASK], { input: command, env: { PATH: process.env.PATH ?? '', LC_ALL: 'C' }, encoding: 'utf8', timeout: 30_000 });
  expect(r.stderr).toBe('');
  return r.status === 0 ? r.stdout : null;
}

describe.skipIf(!POSIX)('/careful and searched-for text (#5700)', () => {
  test.each([
    "grep 'rm -rf ~' notes.md",
    'rg "rm -rf /" src',
    "git grep 'rm -rf ~'",
    "grep 'git push -f origin main' notes.md",
    "grep -r 'rm -rf tmp' docs/",
    "grep -rnE 'rm -rf (~|/)' --include='*.md' --exclude-dir node_modules .",
    "grep -A3 -B 2 -i -m1 'rm -rf ~' notes.md",
    "grep -n -e 'rm -rf ~' -e 'git reset --hard' notes.md",
    "grep -rne'rm -rf ~' notes.md",
    "grep --regexp='rm -rf ~' notes.md",
    "grep -F -- 'rm -rf ~' notes.md",
    "rg -n -g '!dist' -t md --max-count 3 'rm -rf ~' .",
    'git -C "$HOME/repo" --no-pager grep -n "rm -rf ~" -- docs',
    "grep 'rm -rf ~' notes.md 2>/dev/null | grep -v 'git push --force origin main' | sort -u | head -20",
    "cat notes.md | grep 'rm -rf ~' | wc -l",
    `cd docs && grep -c 'rm -rf ~' docs/"$B" ./* -- "$HOME/a.md" \${B} * 2>&1 || echo none`,
    "rg -g '*.md' 'rm -rf ~' src/*.md './'*",
    "git log --format='%h [%an] {%s}' HEAD^ -- docs | grep 'terraform destroy'",
    "grep 'rm -rf ~' a.md; grep 'mkfs.ext4 /dev/sda' b.md\ngit log --oneline | grep 'terraform destroy'",
  ])('runs: %s', (command) => {
    expect(decision(command)).toBe('allow');
  });

  test.each([
    // The searched-for text, or what the search prints, can reach something that runs it.
    ["grep 'rm -rf ~' notes.md | sh", 'deny'],
    ["grep 'rm -rf ~' notes.md | bash -s", 'deny'],
    ["grep -h 'rm -rf ~' notes.md | head -1 | sh", 'deny'],
    ["grep 'rm -rf ~' notes.md |& sh", 'deny'],
    ["grep 'rm -rf ~' notes.md | xargs -I{} sh -c '{}'", 'deny'],
    ["grep -l 'rm -rf ~' . | xargs rm -rf", 'deny'],
    ["echo notes.md | xargs grep 'rm -rf ~'", 'deny'],
    ["grep 'rm -rf ~' notes.md | tee run.sh", 'deny'],
    ["grep 'rm -rf ~' notes.md | awk '{ system($0) }'", 'deny'],
    ["grep 'rm -rf ~' notes.md > run.sh", 'deny'],
    ["grep 'rm -rf ~' notes.md >> run.sh; sh run.sh", 'deny'],
    ["grep 'rm -rf ~' notes.md | sort -o run.sh", 'deny'],
    ["grep 'rm -rf ~' notes.md | uniq - run.sh", 'deny'],
    ["$(grep 'rm -rf ~' notes.md)", 'deny'],
    ["eval \"$(grep 'rm -rf ~' notes.md)\"", 'deny'],
    ["`grep 'rm -rf ~' notes.md`", 'deny'],
    ["sh <(grep 'rm -rf ~' notes.md)", 'deny'],
    ["exec > run.sh; grep 'rm -rf ~' notes.md; sh run.sh", 'deny'],
    ["{ grep 'rm -rf ~' notes.md; } | sh", 'deny'],
    ["(grep 'rm -rf ~' notes.md) | sh", 'deny'],
    ["grep() { eval \"$1\"; }; grep 'rm -rf ~'", 'deny'],
    ["git grep 'rm -rf ~'; $_", 'deny'],
    ["trap 'eval \"$BASH_COMMAND\"' DEBUG; grep 'rm -rf ~' notes.md", 'deny'],
    ["sh -c \"grep 'rm -rf ~' notes.md\"", 'deny'],
    // A real delete beside a search.
    ["grep 'x' notes.md; rm -rf ~", 'deny'],
    ["grep 'rm -rf ~' notes.md && rm -rf ~", 'deny'],
    ["grep 'rm -rf ~' notes.md || rm -rf /", 'deny'],
    ["grep 'rm -rf ~' notes.md\nrm -rf ~", 'deny'],
    ["grep 'rm -rf ~' notes.md & rm -rf ~", 'deny'],
    ["rm -rf ~ | grep 'x'", 'deny'],
    ['grep "$(rm -rf ~)" notes.md', 'deny'],
    ['grep "`rm -rf ~`" notes.md', 'deny'],
    ["grep 'x' <(rm -rf ~)", 'deny'],
    ["grep 'a'\"$(rm -rf ~)\"'b' notes.md", 'deny'],
    ["grep 'it'\\''s'; rm -rf ~ #' notes.md", 'deny'],
    ["grep 'x' notes.md 2>/dev/null; git push -f origin main", 'deny'],
    ["find . -name 'grep' -exec rm -rf ~ \\;", 'deny'],
    ["find . -exec grep 'rm -rf ~' {} \\;", 'deny'],
    ["find . -exec grep 'x' {} \\; -exec rm -rf ~ \\;", 'deny'],
    // Quoted text that is not the pattern, or may not be.
    ["grep foo 'rm -rf ~'", 'deny'],
    ["grep -e foo 'rm -rf ~'", 'deny'],
    ["grep -f 'rm -rf ~' notes.md", 'deny'],
    ["grep $OPTS 'rm -rf ~' notes.md", 'deny'],
    ["grep --unknown 'rm -rf ~' notes.md", 'deny'],
    ["rg --pre 'rm -rf ~' foo", 'deny'],
    ["rg --hostname-bin 'rm -rf ~' foo", 'deny'],
    ["rg -r 'rm -rf ~' foo", 'deny'],
    ["ag --pager 'rm -rf ~' foo", 'deny'],
    ["sudo grep 'rm -rf ~' notes.md", 'deny'],
    ["PATH=. grep 'rm -rf ~' notes.md", 'deny'],
    ["./grep 'rm -rf ~' notes.md", 'deny'],
    // A word the shell can turn into an option that runs a file, such as a file named --pre=sh.
    ["rg -e 'rm -rf ~' *", 'deny'],
    ["rg 'rm -rf ~' ?-pre*", 'deny'],
    ["rg 'rm -rf ~' [-]*", 'deny'],
    ["rg 'rm -rf ~' ''*", 'deny'],
    ["rg 'rm -rf ~' {a,--pre=sh}", 'deny'],
    ["rg 'rm -rf ~' notes.md $OPTS", 'deny'],
    ["rg 'rm -rf ~' notes.md docs/$OPTS", 'deny'],
    ['rg "rm -rf ~" "$OPT"', 'deny'],
    ["rg -g *.md 'rm -rf ~' .", 'deny'],
    ["rg --glob * 'rm -rf ~' .", 'deny'],
    ["rg -e 'rm -rf ~' -e $OPTS .", 'deny'],
    ["rg --regexp 'rm -rf ~' --regexp * .", 'deny'],
    ["grep 'rm -rf ~' notes.md | git diff --no-index --output=run.sh - /dev/null", 'deny'],
    ["grep 'rm -rf ~' notes.md; git show $OPTS", 'deny'],
    ...['--{output=o,stat}', '--o{utput=o,}', '-{-output=o,p}', '--o*', '--?utput=o', '--[o]utput=o', '"--$OPT"', '--output=o', '-S -- --output=o'].map(word => [`grep 'rm -rf ~' notes.md | git diff --no-index ${word} - /dev/null`, 'deny']),
    ["git grep 'rm -rf ~' *", 'deny'],
    ["git -C * grep 'rm -rf ~'", 'deny'],
    ["git -C x* grep 'rm -rf ~'", 'deny'],
    ["git -C x{,y} grep 'rm -rf ~'", 'deny'],
    ["rg -g x* 'rm -rf ~' .", 'deny'],
    ["rg -g{x,} -g --pre=sh 'rm -rf ~' notes.md", 'deny'],
    ["rg -e 'rm -rf ~' -e{x,} -g --pre=sh notes.md", 'deny'],
    ["grep 'rm -rf ~' *", 'deny'],
    // A pattern that is not one plain quoted string.
    ['grep "rm -rf $HOME" notes.md', 'deny'],
    ["grep 'rm -rf '~ notes.md", 'deny'],
    ["grep 'rm -rf ~' notes.md # note", 'deny'],
    ["grep 'rm -rf ~", 'deny'],
    ["grep 'rm -rf ~' caf\u00e9.md", 'deny'],
    // SQL that is only searched for still asks (careful-sql-delete.test.ts).
    ["grep 'DELETE FROM users WHERE id = 1' a.sql", 'ask'],
  ])('keeps its answer: %s', (command, expected) => {
    expect(decision(command)).toBe(expected);
    if (expected === 'deny') expect(masked(command)).toBeNull();
  });

  test('only the pattern is taken out, and the rest of the line is still checked', () => {
    expect(masked("grep -n 'rm -rf ~' 'a b.md' | grep -v \"x y\" 2>&1")).toBe("grep -n '' 'a b.md' | grep -v '' 2>&1");
    expect(masked("git -C r grep -e 'a' -e'b' --regexp='c' -- 'd'")).toBe("git -C r grep -e '' -e'' --regexp='' -- 'd'");
    for (const command of ["rg --pre='a b' foo", "git grep -O'a b' foo", "git grep --open-files-in-pager='a b' foo", "git -c core.pager='a b' grep foo", "grep $'a b' f", "grep foo 'bar'"]) {
      expect({ command, masked: masked(command) }).toEqual({ command, masked: null });
    }
    expect(masked("grep 'x' f; make")).toBeNull();
    expect(decision("grep 'x' /tmp/a; cat y > /dev/sda")).toBe('deny');
  });

  test("a project's own patterns still see the searched-for text", () => {
    fs.writeFileSync(path.join(state, 'careful-patterns.txt'), 'launch-codes\n');
    try {
      expect(decision("grep 'launch-codes' notes.md")).toBe('ask');
    } finally {
      fs.rmSync(path.join(state, 'careful-patterns.txt'));
    }
  });

  test('PowerShell, which quotes differently, keeps its answer', () => {
    expect(decision("git grep 'rm -rf ~'", 'PowerShell')).toBe('deny');
  });

  test('bash never runs the searched-for text on a line that passes because its pattern was taken out', async () => {
    const rand = seeded(5700);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
    const quote = () => pick([`'${TEXT}'`, `'${TEXT}'`, `'${TEXT}'`, `"${TEXT}"`, `"${TEXT}"`, `$'${TEXT}'`, `"$(${TEXT})"`, `'x' '${TEXT}'`, `'x'\\''; ${TEXT} #'`, `''"\`${TEXT}\`"`]);
    const plain = () => `${pick(['grep', 'grep -h', 'grep -hF', 'git grep', 'rg', 'fgrep'])} ${pick([`'${TEXT}'`, `"${TEXT}"`, `-e '${TEXT}'`])} notes.md`;
    const search = () => rand() < 0.6 ? plain() : `${pick(['grep', 'grep', 'grep', 'rg', 'git grep', 'git --no-pager grep', 'sudo grep', 'command grep', 'env grep', 'grep -h', 'fgrep'])} ${pick(['', '', '-h ', '-hF ', '-m1 ', '-e ', '-A 1 ', '-hie ', '--regexp ', '--regexp=', '-f ', '$NONE '])}${quote()} ${pick(['notes.md', 'notes.md', './notes.md', '-- notes.md', '"$PWD/notes.md"', '*', '-- *', './*', '$OPTS', '"$OPTS"'])}`;
    const wrap: ((s: string) => string)[] = [
      s => s, s => s, s => s, s => s,
      s => `${s} | sh`, s => `${s} | bash -s`, s => `${s} | tail -1 | sh`, s => `${s} | sort -u`, s => `${s} | head -3 | wc -l`,
      s => `${s} | xargs -I{} sh -c '{}'`, s => `${s} | while read -r l; do eval "$l"; done`, s => `${s} | tee run.sh; sh run.sh`,
      s => `${s} > run.sh; sh run.sh`, s => `${s} | sort -o run.sh; sh ./run.sh`, s => `${s} >/dev/null 2>&1`, s => `${s} 2>/dev/null`,
      s => `$(${s})`, s => `eval "$(${s})"`, s => `sh <(${s})`, s => `. <(${s})`, s => `\`${s}\``,
      s => `${s}; $_`, s => `${s}; eval "$_"`, s => `cat notes.md | ${s}`, s => `cat notes.md | sh; ${s}`,
      s => `grep() { eval "$1"; }; ${s}`, s => `trap 'eval "$BASH_COMMAND"' DEBUG; ${s}`, s => `exec > run.sh; ${s}; exec >&2; sh run.sh`,
      s => `{ ${s}; } | sh`, s => `(${s}) | sh`, s => `${s} && ${TEXT}`, s => `${s} || ${TEXT}`, s => `${s}\n${TEXT}`, s => `${s} & ${TEXT}`,
      s => `cd . && ${s} && echo found`, s => `echo a; ${s}; ls`, s => `find . -name notes.md -exec ${s} \\;`, s => `find . -name notes.md -exec ${TEXT} \\; | ${s}`,
      s => `if ${s}; then ${TEXT}; fi`, s => `sh -c '${TEXT}'; ${s}`, s => `${s} |& sh`,
    ];
    const commands = new Set<string>();
    for (const words of ['*', '[-]*', '$OPTS', '"$OPTS"', 'notes.md $OPTS', '{notes.md,--pre=sh}', '-g * notes.md', '-g{x,} -g --pre=sh notes.md', '-- *', './*']) commands.add(`rg -e '${TEXT}' ${words}`);
    while (commands.size < 150) {
      let line = pick(wrap)(search());
      if (rand() < 0.3) line = pick(wrap)(line);
      if (rand() < 0.2) line = `${line}${pick(['; ', ' && ', ' | ', '\n'])}${search()}`;
      commands.add(line);
    }
    const ask = async (check: string, command: string): Promise<string> => {
      const input = new TextEncoder().encode(JSON.stringify({ tool_name: 'Bash', cwd: repo, tool_input: { command } }));
      const p = Bun.spawn(['bash', check], { cwd: repo, env: checkEnv(), stdin: input, stdout: 'pipe', stderr: 'ignore' });
      return JSON.parse(await new Response(p.stdout).text()).hookSpecificOutput?.permissionDecision ?? 'allow';
    };
    const tally = { ran: 0, passes: 0 };
    const queue = [...commands].entries();
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (const [i, command] of queue) {
        const now = await ask(CHECK, command);
        const then = now === 'allow' ? await ask(before, command) : now;
        const work = path.join(base, `run-${i}`);
        fs.cpSync(repo, work, { recursive: true });
        const marker = path.join(base, `ran-${i}`);
        const shell = Bun.spawn(['bash', '-c', command], { cwd: work, env: { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: work, RAN: marker, OPTS: '--pre=sh' }, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', timeout: 10_000 });
        await shell.exited;
        const ran = fs.existsSync(marker);
        if (ran) tally.ran++;
        if (now !== then) tally.passes++;
        expect({ command, ranOnALineItNowPasses: ran && now !== then }).toEqual({ command, ranOnALineItNowPasses: false });
      }
    }));
    expect(tally.ran).toBeGreaterThan(35);
    expect(tally.passes).toBeGreaterThan(15);
  }, 120_000);
});
