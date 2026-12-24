/**
 * A test that proves a review finding is fixed (docs/ship-policy.md#fixed-findings): it ran and failed on a commit that still has the
 * bug, with today's test files, and passes on the commit in hand. gstack-approvals fixed runs both in checkouts of their own and records
 * the result as a ruling, so every reader of rulings closes the finding while the code still holds that test and no later review raises the finding again.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { hasTest, NESTED } from './ruled-notes';
import { spawnSync } from './spawn-sync';
import { isTestCode } from './ship-patch';
import { matchesAny } from './ship-policy';
import { CARRY_TEST_CODE_GLOBS } from './ship-receipt';

export interface FixProof { before: string; head: string; file: string; name: string }
export type FixProofResult = { ok: true; proof: FixProof; failure: string } | { ok: false; why: string };

const TIMEOUT_MS = 15 * 60_000;
const FAILED = /\bfail(?:ed|ure)?\b|\bnot ok\b|^rspec |[✗✘×✕●]/i;
/** A line that names a test and is no failure of it: a pass, a filter that matched nothing, or the command itself. */
const NO_FAILURE = /^(?:\(pass\)|[✓√]|ok\b|PASS\b|--- PASS|[$>] )|\bmatched 0\b|\bno tests? /i;
/** How a runner prints a named test that passed. */
const PASSED = /^\(pass\)|[✓✔√]|\bPASS(?:ED)?\b|\bok\b/i;
/** Variables that make a runner leave its passing tests out of the output. */
const QUIET = ['CLAUDECODE', 'AGENT', 'REPL_ID'];
const SKIPPED = /^\((?:skip|todo)\)|^[○↓] |\bSKIP(?:PED)?\b|\bskipped\b|\.\.\. ignored\b|# (?:skip|todo)\b/i;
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
/** Whether a line of output is about the test `name` and no other whose name only holds it, or one the line says is in another file. */
const isAbout = (line: string, name: string, file: string) => {
  const said = /(\S+\.\w+)::/.exec(line)?.[1];
  if (said && !`/${file}`.endsWith(`/${said.replace(/^(?:\.?\/)+/, '')}`) && !said.endsWith(`/${file}`)) return false;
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
  if (!hasTest(git(root, ['cat-file', 'blob', `${head}:${file}`]) ?? '', name)) return no(`${file} has no test "${name}" that runs; give the name as it stands in that file`);
  const own = name.split(NESTED).at(-1)!;
  // A file counts by a test's name anywhere, or by declaring it in the same language: runners also take tests from files that don't look like any.
  const holders = (...how: string[]) => (git(root, ['-c', 'core.quotePath=false', 'grep', '-l', '--full-name', ...how, head]) ?? '').split('\n').map(l => l.slice(head.length + 1)).filter(f => f && f !== file);
  const twin = holders('-F', '-e', own).find(f => matchesAny(CARRY_TEST_CODE_GLOBS, f)) ?? holders('-E', '-e', `(def|func|fn|void|class)[[:space:]]+${own.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^[:alnum:]_]|$)`).find(f => path.extname(f) === path.extname(file));
  if (twin) return no(`${twin} has "${own}" too, so nobody can tell which of the two ran; give the test a name of its own`);
  const changed = (filter: string) => git(root, ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--name-only', `--diff-filter=${filter}`, before, head])?.split('\n').filter(f => f && isTestCode(f));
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
    for (const d of DEPENDENCIES) if (fs.existsSync(path.join(root, d)) && !fs.existsSync(path.join(wt, d))) fs.symlinkSync(path.join(root, d), path.join(wt, d));
    const r = spawnSync(o.command[0]!, o.command.slice(1), { cwd: wt, encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024, env: { ...ownEnv(), NO_COLOR: '1' } });
    if (r.error) return `${o.command[0]} did not run to its end: ${r.error.message}`;
    return { status: r.status, lines: `${r.stdout ?? ''}\n${r.stderr ?? ''}`.replace(/\x1b\[[0-9;]*m/g, '').split('\n').map(l => l.trim()).filter(Boolean) };
  };
  const last = (lines: string[]) => (lines.at(-1) ?? 'it printed nothing').slice(0, 300);
  try {
    const old = run('before', before, tests);
    if (typeof old === 'string') return no(old);
    if (old.status === 0) return no(`the test passes at ${before.slice(0, 12)} too, so it does not show the bug; name an earlier commit, or a test that fails on the bug`);
    const failure = old.lines.find(l => isAbout(l, name, file) && !NO_FAILURE.test(l) && FAILED.test(l.replace(name, '')));
    if (!failure) return no(`"${name}" never ran at ${before.slice(0, 12)}, so nothing shows that it fails on the bug: the command exited ${old.status} and printed no failure with that name (last line: ${last(old.lines)}). A file or function the old commit does not have is no failing test; write the test so that it runs there, or have someone else confirm the fix`);
    if (old.lines.some(l => isAbout(l, name, file) && PASSED.test(l.replace(name, '')) && !FAILED.test(l.replace(name, '')))) return no(`"${name}" fails and passes at ${before.slice(0, 12)}, so nobody can tell which run is the test's; give the test a name of its own, or run only that one`);
    const now = run('now', head, []);
    if (typeof now === 'string') return no(now);
    const skipped = now.lines.find(l => isAbout(l, name, file) && SKIPPED.test(l.replace(name, '')));
    if (now.status !== 0 || skipped) return no(skipped ? `"${name}" is skipped at ${head.slice(0, 12)}: ${skipped.slice(0, 300)}` : `the test fails at ${head.slice(0, 12)}, so the finding is still open (last line: ${last(now.lines)})`);
    if (!now.lines.some(l => isAbout(l, name, file) && !/^[$>] /.test(l) && PASSED.test(l.replace(name, '')))) return no(`nothing shows that "${name}" ran at ${head.slice(0, 12)}: the command passed and printed no pass with that name (last line: ${last(now.lines)}). Name the test as its runner prints it, and use the option that lists passing tests, such as --verbose or -v`);
    return { ok: true, proof: { before, head, file, name }, failure: failure.slice(0, 300) };
  } finally {
    for (const label of ['before', 'now']) git(root, ['worktree', 'remove', '--force', path.join(dir, label)]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
