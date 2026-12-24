/**
 * A test that proves a review finding is fixed (docs/ship-policy.md#fixed-findings): it ran and failed on a commit that still has the
 * bug, with today's test files, and passes on the commit in hand. gstack-approvals fixed runs both in checkouts of their own and records
 * the result as a ruling, so every reader of rulings closes the finding while the code still holds that test and no later review raises the finding again.
 * It catches honest mistakes, not a test written to fool it: its author could as well log the finding as fixed. What closed it is listed in the pull request.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { markTest, NESTED } from './ruled-notes';
import { spawnSync } from './spawn-sync';
import { isTestCode } from './ship-patch';
import { matchesAny } from './ship-policy';
import { CARRY_TEST_GLOBS } from './ship-receipt';

export interface FixProof { before: string; head: string; file: string; name: string }
export type FixProofResult = { ok: true; proof: FixProof; failure: string } | { ok: false; why: string };

const TIMEOUT_MS = 15 * 60_000;
const FAILED = /\bfail(?:ed|ure)?\b|\bnot ok\b|^rspec |[✗✘✖×✕●]/i;
/** A line that names a test and is no failure of it: a pass, a filter that matched nothing, or the command itself. */
const NO_FAILURE = /^(?:\(pass\)|[✓√]|ok\b|PASS\b|--- PASS|[$>] )|\bmatched 0\b|\bno tests? /i;
/** How a runner prints a named test that passed. */
const PASSED = /^\(pass\)|[✓✔√]|\bPASS(?:ED)?\b|\bok\b/i;
/** Variables that make a runner leave its passing tests out of the output. */
const QUIET = ['CLAUDECODE', 'AGENT', 'REPL_ID'];
const SKIPPED = /^\((?:skip|todo)\)|^[○↓] |\bSKIP(?:PED)?\b|\bskipped\b|\.\.\. ignored\b|# (?:skip|todo)\b/i;
/** What runners print for a check that failed, at the start of its own line: no line of source they quote, and no path, reads like it. */
const CHECK_FAILED = /^(?:error: |E +|\[?ERROR\]? +|thrown: ")?(?:[\w.$]*(?:AssertionError|AssertionFailedError|ComparisonFailure)\b|expect\(\S*\)\.|assertion\b.* failed\b)|^E +(?:assert\b|Failed: )|^expected(?:: | .* (?:to|but)\b)|^(?:code|name): '?(?:ERR_ASSERTION|AssertionError)\b|^\S+_test\.go:\d+: |^thread .* panicked at .*assertion\b.* failed\b/i;
/** Any other error: the test stopped before a check could fail, most often because the old code lacks what it calls. */
const STOPPED = /^(?:error: |E +|Uncaught +|\[?ERROR\]? +|(?:error|name): '|\[)?(?:[\w.$]*(?:Type|Reference|Syntax|Range|Name|Attribute|Import|ModuleNotFound|Key|Index|Value|FileNotFound|NoMethod|Argument|Load|Unbound\w*|Runtime|Zero\w+|OS|IO|Linkage|NoSuchMethod)(?:Error|Exception)\b(?! was)|panic: |runtime error: )|is not a function\b|Cannot find (?:module|package)\b|\bundefined: /;
const SETUP_FAILED = /hookFailed|cancelledByParent|testAborted|testTimeoutFailure|["“](?:before|after) (?:each|all)["”] hook|\bERROR at (?:setup|teardown) of\b|\bat (?:async )?(?:TestHook\.run|\w+\.runHook)\b|did not finish before its parent|\bcancelled [1-9]/i;
/** How runners total the tests that failed. */
const TOTAL_FAILED = [/(?:^|[^\w.])(\d+)\s+fail(?:ed|ing|ures?|s)?\b/gi, /\bfail(?:ed|ures?|s)?:?\s+(\d+)\b/gi];
/** A result line of a failed test, by the marks a test file's own line doesn't use. */
const FAILED_TEST = /^(?:\(fail\)|not ok\b|--- FAIL:|[✗✘✖×✕] )|::\S.* FAILED\b|^test .* \.\.\. FAILED$/;
const QUOTED = /^>?\s*\d+ ?\||^> /;
/** Dependencies a checkout of its own does not have. */
const DEPENDENCIES = ['node_modules', 'vendor', '.venv', 'venv'];

/** This process's variables, without the ones that would point Git in a checkout of its own back at this one, or quiet a runner. */
const ownEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !QUIET.includes(k) && !/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|PREFIX)$/.test(k)));
const git = (cwd: string, args: string[]) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024, env: ownEnv() });
  return r.status === 0 ? String(r.stdout ?? '').trim() : null;
};
const commitOf = (cwd: string, ref: string) => git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
const entryOf = (cwd: string, commit: string, file: string) => git(cwd, ['--literal-pathspecs', 'ls-tree', '--full-tree', commit, '--', file]);

/** What a runner prints after a test's name: nothing, how long it took, how far it got, or, in pytest's summary, why it failed. */
const AFTER_NAME = /^\s*(?:$|[[(]\s*[\d.]+\s*(?:m?s|%)\s*[\])]|\.{3}|[\d.]+\s*m?s\b)/;
/** Whether a line of output is about the test `name` and no other whose name only holds it. */
const isAbout = (line: string, name: string) => {
  const rest = line.replace(/\b(?:PASS(?:ED)?|FAIL(?:ED)?|SKIP(?:PED)?)\b/g, ' '), at = rest.indexOf(name), after = rest.slice(at + name.length);
  return at >= 0 && /(?:^|[^\w\s]\s*|^test )$/.test(rest.slice(0, at)) && (AFTER_NAME.test(after) || (/^(?:FAILED|ERROR) \S+::/.test(line) && after.startsWith(' - ')));
};

/** Runs `command` at `before`, with the test files of HEAD, and at HEAD. It proves the fix when `name` fails on the first and nothing fails on the second. */
export function proveFix(cwd: string, o: { before: string; test: string; command: readonly string[] }): FixProofResult {
  const no = (why: string): FixProofResult => ({ ok: false, why });
  const root = git(cwd, ['rev-parse', '--show-toplevel']), head = commitOf(cwd, 'HEAD'), before = commitOf(cwd, o.before);
  const at = o.test.indexOf('::'), file = at > 0 ? o.test.slice(0, at) : '', name = at > 0 ? o.test.slice(at + 2).trim() : '';
  if (!root || !head) return no('this is not a Git checkout with a commit');
  if (!file || !name || !o.command.length) return no("it needs --test '<test file>::<test name>' and, after --, the command that runs it");
  if (!before) return no(`--before ${o.before} is no commit in this repository`);
  if (before === head || git(root, ['merge-base', '--is-ancestor', before, head]) === null) return no(`--before ${before.slice(0, 12)} is not an earlier commit of this branch; name one that still has the bug`);
  if (!/ blob /.test(entryOf(root, head, file) ?? '')) return no(`${file} is not in the current commit; commit the test first`);
  // Another file can hold a test of that name, and a runner need not say which one it ran. So both runs use the named file with the test
  // renamed there: only a result under that new name is this test's.
  const own = name.split(NESTED).at(-1)!, mark = `${own}_gstack`, shown = name.slice(0, name.length - own.length) + mark;
  const marked = markTest(git(root, ['cat-file', 'blob', `${head}:${file}`]) ?? '', name, mark);
  if (!marked) return no(`${file} has no test "${name}" that runs, or holds that name more than once; give the name as it stands in that file, and let it stand there only once`);
  // Only what names the test changes: the last argument that is just the name, or the name inside a longer one, but not a program, subcommand or option.
  const named = o.command.lastIndexOf(own), command = o.command.map((arg, i) => {
    if (i === 0 || (arg === own && (i === 1 || i !== named))) return arg;
    const option = /^-[^=]*(?:=|$)/.exec(arg)?.[0] ?? '';
    return option + arg.slice(option.length).split(file).map(part => part.replaceAll(own, () => mark)).join(file);
  }), plain = (l: string) => l.replaceAll(mark, () => own);
  const changed = (filter: string) => git(root, ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--name-only', `--diff-filter=${filter}`, before, head])?.split('\n').filter(f => f && (isTestCode(f) || matchesAny(CARRY_TEST_GLOBS, f) || /(?:^|\/)(?:tests?|spec|fixtures|__fixtures__|testdata)\//.test(f)));
  const added = changed('AMT'), gone = changed('D');
  if (!added || !gone) return no(`git could not list what changed since ${before.slice(0, 12)}`);
  const tests = [...new Set([file, ...added])];
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'gstack-fix-'));
  const run = (label: string, commit: string, overlay: readonly string[]): { status: number | null; lines: string[] } | string => {
    const wt = path.join(dir, label);
    if (git(root, ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-q', '--detach', wt, commit]) === null) return `git could not check out ${commit.slice(0, 12)} beside this checkout`;
    const top = git(wt, ['rev-parse', '--show-toplevel']);
    if (!top || fs.realpathSync.native(top) !== fs.realpathSync.native(wt)) return `git does not work in the checkout of ${commit.slice(0, 12)} it just made`;
    if (overlay.length) for (const f of gone) fs.rmSync(path.join(wt, f), { force: true });
    if (overlay.length && git(wt, ['--literal-pathspecs', 'checkout', '-q', head, '--', ...overlay]) === null) return `git could not put the current test files on ${commit.slice(0, 12)}`;
    fs.writeFileSync(path.join(wt, file), marked);
    for (const d of DEPENDENCIES) if (fs.existsSync(path.join(root, d)) && !fs.existsSync(path.join(wt, d))) fs.symlinkSync(path.join(root, d), path.join(wt, d));
    const r = spawnSync(command[0]!, command.slice(1), { cwd: wt, encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024, env: { ...ownEnv(), NO_COLOR: '1' } });
    if (r.error) return `${o.command[0]} did not run to its end: ${r.error.message}`;
    return { status: r.status, lines: `${r.stdout ?? ''}\n${r.stderr ?? ''}`.replace(/\x1b\[[0-9;]*m/g, '').split('\n').map(l => l.trim()).filter(Boolean) };
  };
  const isOf = (l: string, test: string) => isAbout(l, test) && !/^[$>] |\bmatched 0\b|\bno tests? /i.test(l);
  const elsewhere = (r: { lines: string[] }) => { const l = r.lines.find(l => isOf(l, name) && (FAILED.test(l.replace(name, '')) || PASSED.test(l.replace(name, '')))); return l && `another file has a test "${name}" too, and this command runs it: ${l.slice(0, 300)}. Run only ${file}, or give the test a name of its own`; };
  const last = (lines: string[]) => plain(lines.at(-1) ?? 'it printed nothing').slice(0, 300);
  try {
    const old = run('before', before, tests);
    if (typeof old === 'string') return no(old);
    if (elsewhere(old)) return no(elsewhere(old)!);
    if (old.status === 0) return no(`the test passes at ${before.slice(0, 12)} too, so it does not show the bug; name an earlier commit, or a test that fails on the bug`);
    const failure = old.lines.find(l => isAbout(l, shown) && !NO_FAILURE.test(l) && FAILED.test(l.replace(shown, '')));
    if (!failure) return no(`"${name}" never ran at ${before.slice(0, 12)}, so nothing shows that it fails on the bug: the command exited ${old.status} and printed no failure with that name (last line: ${last(old.lines)}). A file or function the old commit does not have is no failing test; write the test so that it runs there, or have someone else confirm the fix`);
    if (old.lines.some(l => isAbout(l, shown) && PASSED.test(l.replace(shown, '')) && !FAILED.test(l.replace(shown, '')))) return no(`"${name}" fails and passes at ${before.slice(0, 12)}, so nobody can tell which run is the test's; give the test a name of its own, or run only that one`);
    const said = old.lines.filter(l => !QUOTED.test(l)), setup = said.find(l => SETUP_FAILED.test(l));
    if (setup) return no(`"${name}" failed at ${before.slice(0, 12)} in its setup or was cut off, so it never got to the bug: ${plain(setup).slice(0, 300)}`);
    const totals = said.flatMap(l => TOTAL_FAILED.flatMap(re => [...l.replace(shown, '').matchAll(re)].map(m => Number(m[1]))));
    const beside = said.find(l => FAILED_TEST.test(l) && !isAbout(l, shown) && !(/^--- FAIL: (\S+)/.exec(l)?.[1] && shown.startsWith(`${/^--- FAIL: (\S+)/.exec(l)![1]}/`)));
    if (Math.max(0, ...totals) > 1 || (!totals.length && beside)) return no(`other tests fail at ${before.slice(0, 12)} too, so nobody can tell which check failed in "${name}"; run only that test, with your runner's option for a name`);
    const stopped = said.find(l => STOPPED.test(l.replace(shown, '')));
    if (stopped || !said.some(l => CHECK_FAILED.test(l))) return no(`"${name}" failed at ${before.slice(0, 12)} and no check in it did, so its setup or missing code may have stopped it (${stopped ? `it says: ${plain(stopped).slice(0, 300)}` : `last line: ${last(old.lines)}`}). Write the test so that a check fails on the bug, or have someone else confirm the fix`);
    const now = run('now', head, []);
    if (typeof now === 'string') return no(now);
    if (elsewhere(now)) return no(elsewhere(now)!);
    const skipped = now.lines.find(l => isAbout(l, shown) && SKIPPED.test(l.replace(shown, '')));
    if (now.status !== 0 || skipped) return no(skipped ? `"${name}" is skipped at ${head.slice(0, 12)}: ${plain(skipped).slice(0, 300)}` : `the test fails at ${head.slice(0, 12)}, so the finding is still open (last line: ${last(now.lines)})`);
    if (!now.lines.some(l => isAbout(l, shown) && !/^[$>] /.test(l) && PASSED.test(l.replace(shown, '')))) return no(`nothing shows that "${name}" ran at ${head.slice(0, 12)}: the command passed and printed no pass with that name (last line: ${last(now.lines)}). Name the test as its runner prints it, and use the option that lists passing tests, such as --verbose or -v`);
    return { ok: true, proof: { before, head, file, name }, failure: plain(failure).slice(0, 300) };
  } finally {
    for (const label of ['before', 'now']) git(root, ['worktree', 'remove', '--force', path.join(dir, label)]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
