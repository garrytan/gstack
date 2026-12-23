/**
 * finding-proof: a regression test run on both sides of a fix (docs/review-policy.md#what-closes-a-finding).
 *
 * The named test runs on the code a review raised a blocking finding on and on HEAD, each checked out into its own temporary worktree, so
 * nothing an uncommitted or generated file does here reaches either run. `fixed` needs a case that fails on the first and passes on the
 * second; `not-a-bug` needs one that passes on both. A test that cannot load on the old code shows nothing. The older side gets the test
 * code of HEAD on top, because the test is usually newer than the bug.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Env } from './approval-record';
import { finalAttempt, readJunit } from './junit';
import { isTestFile } from './pregate/import-graph';
import { isSecurityFinding, REDACTED_FINDING, REDACTED_REASON, REDACTED_WORDS } from './security-findings';
import { spawnSync } from './spawn-sync';

export const FINDING_PROOF = 'finding-proof';
/** Whether a review log holds a recorded test. One that can't be read holds none: whoever reads its reviews refuses it. */
export function holdsProof(log: string): boolean {
  try { return fs.readFileSync(log, 'utf8').includes(`"${FINDING_PROOF}"`); } catch { return false; }
}
export type ProofClaim = 'fixed' | 'not-a-bug';
export interface ProofSide { commit: string; tree: string; failed: string[]; passed: string[]; output: string; output_sha256: string }
export interface FindingProof {
  skill: typeof FINDING_PROOF; schema: 1; timestamp: string; finding: string; claim: ProofClaim;
  test: { file: string; sha256: string; cases: string[] }; command: string[]; before: ProofSide; after: ProofSide;
}
/** The finding, the code it was raised on, and how many findings its id holds when a review reported more than one there. */
export interface ProofTarget { finding: string; commit: string; tree: string; paths: readonly string[]; several?: number }
type Refused = { ok: false; why: string };
export type ProofResult = { ok: true; proof: FindingProof } | Refused;

const SIDE_TIMEOUT_MS = 15 * 60_000;
const MAX_OUTPUT = 1024 * 1024;
const TEST_SUPPORT = /(^|\/)(?:tests?|specs?|e2e|__tests__|__fixtures__|__snapshots__|testdata)\/|(^|\/)conftest\.py$/;
const DEPENDENCY_DIRS = new Set(['node_modules', '.venv', 'venv', 'vendor']);
/** What each runner prints for code or a package that is not there, which is a test that could not run rather than one that failed. */
const NOT_LOADED = /Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND|Export named .* not found|does not provide an export named|ModuleNotFoundError|ImportError/;
const sha256 = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const list = (names: readonly string[]) => names.slice(0, 5).map(n => `"${n}"`).join(', ') + (names.length > 5 ? ` and ${names.length - 5} more` : '');

function git(cwd: string, args: string[], input?: string): { ok: boolean; out: string; err: string } {
  const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', timeout: 300_000, maxBuffer: 256 * 1024 * 1024, ...(input === undefined ? {} : { input }) });
  return { ok: r.status === 0, out: String(r.stdout ?? ''), err: String(r.stderr ?? '').trim() };
}

interface Runner { argv: string[]; cwd: string; report?: 'cargo' }

/** The nearest folder at or above `file` that holds one of `names`, else the root; relative to the root. */
function packageOf(root: string, file: string, names: readonly string[]): string {
  for (let dir = path.posix.dirname(file); dir !== '.'; dir = path.posix.dirname(dir)) if (names.some(n => fs.existsSync(path.join(root, dir, n)))) return dir;
  return '.';
}

/** How this repository runs the one test file `file`, writing JUnit to `junit`; undefined when gstack does not know its runner. */
export function runnerFor(root: string, file: string, junit: string): Runner | undefined {
  const cargo = /^(?:(.*)\/)?tests\/([^/]+)\.rs$/.exec(file);
  if (cargo && fs.existsSync(path.join(root, cargo[1] ?? '.', 'Cargo.toml'))) return { argv: ['cargo', 'test', '--test', cargo[2]!], cwd: cargo[1] ?? '.', report: 'cargo' };
  if (file.endsWith('.py')) {
    const cwd = packageOf(root, file, ['pyproject.toml', 'pytest.ini', 'setup.py', 'setup.cfg', 'tox.ini']);
    const python = [path.join(cwd, '.venv/bin/python'), '.venv/bin/python'].map(p => path.join(root, p)).find(p => fs.existsSync(p)) ?? 'python3';
    return { argv: [python, '-m', 'pytest', path.posix.relative(cwd, file), '-q', `--junitxml=${junit}`], cwd };
  }
  if (!/\.[cm]?[jt]sx?$/.test(file)) return;
  let text = '', scripts = '';
  try { text = fs.readFileSync(path.join(root, file), 'utf8'); } catch { return; }
  const cwd = packageOf(root, file, ['package.json']), rel = path.posix.relative(cwd, file);
  try { scripts = JSON.stringify(JSON.parse(fs.readFileSync(path.join(root, cwd, 'package.json'), 'utf8')).scripts ?? {}); } catch { /* no package.json */ }
  const vitest = [path.join(cwd, 'node_modules/.bin/vitest'), 'node_modules/.bin/vitest'].map(p => path.join(root, p)).find(p => fs.existsSync(p));
  if (/['"]bun:test['"]/.test(text)) return { argv: ['bun', 'test', `./${rel}`, '--reporter=junit', `--reporter-outfile=${junit}`], cwd };
  if (/['"]node:test['"]/.test(text)) return { argv: ['node', '--test', '--test-reporter=junit', `--test-reporter-destination=${junit}`, rel], cwd };
  if (vitest && (/['"]vitest['"]/.test(text) || /\bvitest\b/.test(scripts))) return { argv: [vitest, 'run', rel, '--reporter=junit', `--outputFile=${junit}`], cwd };
  if (/\bbun test\b/.test(scripts) && !/['"]@jest\/globals['"]|['"]vitest['"]/.test(text)) return { argv: ['bun', 'test', `./${rel}`, '--reporter=junit', `--reporter-outfile=${junit}`], cwd };
}

/** Give `dir` the installed packages of the checkout at `root`; a workspace package that lives in the checkout itself points into `dir` instead. */
function linkDependencies(root: string, dir: string): void {
  const real = fs.realpathSync(root);
  const link = (from: string, to: string) => {
    let target = from;
    try {
      const inside = path.relative(real, fs.realpathSync(from));
      if (!inside.startsWith('..') && !path.isAbsolute(inside) && !inside.split(path.sep).some(p => DEPENDENCY_DIRS.has(p))) target = path.join(dir, inside);
    } catch { return; }
    fs.symlinkSync(target, to);
  };
  for (const found of git(root, ['ls-files', '-z', '--others', '--directory']).out.split('\0')) {
    const rel = found.replace(/\/$/, ''), from = path.join(root, rel), to = path.join(dir, rel);
    if (!DEPENDENCY_DIRS.has(path.basename(rel)) || fs.existsSync(to) || !fs.existsSync(path.dirname(to))) continue;
    if (path.basename(rel) !== 'node_modules') { fs.symlinkSync(fs.realpathSync(from), to); continue; }
    fs.mkdirSync(to);
    for (const name of fs.readdirSync(from)) {
      if (!name.startsWith('@')) { link(path.join(from, name), path.join(to, name)); continue; }
      fs.mkdirSync(path.join(to, name));
      for (const scoped of fs.readdirSync(path.join(from, name))) link(path.join(from, name, scoped), path.join(to, name, scoped));
    }
  }
}

/** Check `tree` out into `dir` as a worktree of `commit`; returns why it could not. */
function checkOut(root: string, dir: string, commit: string, tree: string): string | undefined {
  for (const [cwd, args] of [
    [root, ['worktree', 'add', '--quiet', '--detach', '--no-checkout', dir, commit]], [dir, ['read-tree', tree]], [dir, ['checkout-index', '--all', '--force', '--quiet']],
  ] as Array<[string, string[]]>) {
    const r = git(cwd, args);
    if (!r.ok) return r.err.split('\n').at(-1) || `git ${args[0]} failed`;
  }
}

/** Put the test code of `head` over `tree` in `dir`, leaving the finding's own files as they were raised. */
function addTestCode(dir: string, tree: string, head: string, test: string, paths: readonly string[]): string | undefined {
  const changed = git(dir, ['diff', '-z', '--no-renames', '--diff-filter=d', '--name-only', tree, head]).out.split('\0').filter(p => p && (isTestFile(p) || TEST_SUPPORT.test(p)) && !paths.includes(p));
  const r = git(dir, ['--literal-pathspecs', 'checkout', '--quiet', head, '--pathspec-from-file=-', '--pathspec-file-nul'], [...new Set([test, ...changed])].join('\0'));
  return r.ok ? undefined : r.err.split('\n').at(-1) || 'git checkout failed';
}

interface Ran { failed: string[]; passed: string[]; unloaded: boolean; output: string; argv: string[] }

function runTest(dir: string, file: string, scratch: string, env: Env): Ran | undefined {
  const junit = path.join(scratch, 'junit.xml'), runner = runnerFor(dir, file, junit);
  if (!runner) return;
  fs.rmSync(junit, { force: true });
  const { GIT_DIR: _d, GIT_WORK_TREE: _w, GIT_INDEX_FILE: _i, ...own } = env;
  const cwd = path.join(dir, runner.cwd), pythonpath = [path.join(cwd, 'src'), cwd, own.PYTHONPATH].filter(Boolean).join(path.delimiter);
  const r = spawnSync(runner.argv[0]!, runner.argv.slice(1), { cwd, env: { ...own, PYTHONPATH: pythonpath, PYTHONDONTWRITEBYTECODE: '1' } as NodeJS.ProcessEnv, encoding: 'utf8', timeout: SIDE_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024 });
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? `\n${r.error.message}` : ''}`, ran: Ran = { failed: [], passed: [], unloaded: false, output, argv: runner.argv.map(a => a.replace(junit, '<junit>').replace(dir, '<checkout>')) };
  if (runner.report === 'cargo') {
    for (const m of output.matchAll(/^test (\S+)(?: - should panic)? \.\.\. (ok|FAILED)$/gm)) (m[2] === 'ok' ? ran.passed : ran.failed).push(m[1]!);
  } else {
    try {
      for (const t of readJunit(junit).tests) {
        const name = t.path.join(' > '), end = finalAttempt(t);
        if (end === 'pass') ran.passed.push(name);
        else if (end === 'fail' && NOT_LOADED.test(t.excerpt.join('\n'))) ran.unloaded = true;
        else if (end === 'fail') ran.failed.push(name);
      }
    } catch { /* it wrote no result, so no case ran */ }
  }
  ran.unloaded ||= !ran.failed.length && !ran.passed.length;
  return ran;
}

const tail = (r: Ran) => r.output.trim().split('\n').slice(-6).join('\n');
const CANNOT_RUN = 'it runs bun, vitest, node:test and pytest files, and Rust tests under tests/';
interface Sides { file: string; dirs: { before: string; after: string }; headTree: string; run: (side: 'before' | 'after') => Ran | undefined }

/** Check `older` and `head` out side by side, the older one with the test code of `head` on top, and hand `use` a way to run `test` on each. */
function onBothSides<T>(root: string, env: Env, o: { older: { commit: string; tree: string; paths: readonly string[] }; test: string; head: string }, use: (s: Sides) => T): T | Refused {
  const no = (why: string): Refused => ({ ok: false, why });
  const file = path.posix.normalize(o.test.replace(/\\/g, '/').replace(/^\.\//, ''));
  if (!git(root, ['rev-parse', '--verify', '--quiet', `${o.head}:${file}`]).ok) return no(`${file} is not committed at ${o.head.slice(0, 12)}; commit the test first`);
  const headTree = git(root, ['rev-parse', `${o.head}^{tree}`]).out.trim();
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsp-'))), dirs = { before: path.join(scratch, 'before'), after: path.join(scratch, 'after') };
  try {
    const failed = checkOut(root, dirs.before, o.older.commit, o.older.tree) ?? addTestCode(dirs.before, o.older.tree, o.head, file, o.older.paths) ?? checkOut(root, dirs.after, o.head, headTree);
    if (failed) return no(`cannot check the two versions out: ${failed}`);
    for (const dir of [dirs.before, dirs.after]) linkDependencies(root, dir);
    return use({ file, dirs, headTree, run: side => runTest(dirs[side], file, scratch, env) });
  } finally {
    for (const dir of Object.values(dirs)) git(root, ['worktree', 'remove', '--force', dir]);
    fs.rmSync(scratch, { recursive: true, force: true });
    git(root, ['worktree', 'prune']);
  }
}

/** Run `test` where the finding was raised and at `head`; the outputs are kept in `keep`. Nothing is recorded here. */
export function proveFinding(root: string, env: Env, o: { target: ProofTarget; test: string; claim: ProofClaim; head: string; keep: string }): ProofResult {
  const { target, claim } = o, no = (why: string): Refused => ({ ok: false, why });
  if (!git(root, ['cat-file', '-e', `${target.commit}^{commit}`]).ok || !git(root, ['cat-file', '-e', `${target.tree}^{tree}`]).ok) {
    return no(`the code the finding was raised on (${target.tree.slice(0, 12) || 'unknown'}) is not in this repository, because the review read uncommitted work or its commit was never fetched, so no test can run on it`);
  }
  return onBothSides(root, env, { older: target, test: o.test, head: o.head }, ({ file, dirs, headTree, run }): ProofResult => {
    const after = run('after');
    if (!after) return no(`gstack cannot run ${file}: ${CANNOT_RUN}. A reviewer can close the finding in a review that is happening anyway by saying why no such test can show it`);
    if (after.failed.length) return no(`${list(after.failed)} fail${after.failed.length === 1 ? 's' : ''} at ${o.head.slice(0, 12)}, so the test does not show the finding is gone:\n${tail(after)}`);
    if (!after.passed.length) return no(`${file} ran no case at ${o.head.slice(0, 12)}:\n${tail(after)}`);
    const before = run('before')!;
    const wanted = claim === 'fixed' ? before.failed : before.passed, cases = after.passed.filter(n => wanted.includes(n));
    const at = `${target.commit.slice(0, 12)}, where the finding was raised`;
    if (claim === 'not-a-bug' && before.failed.length) return no(`${list(before.failed)} fail${before.failed.length === 1 ? 's' : ''} at ${at}, so the test shows a bug there:\n${tail(before)}`);
    if (!cases.length) {
      return no(before.unloaded && !before.passed.length ? `${file} could not load at ${at}, and a test that cannot load does not show the bug; test it through code that was already there:\n${tail(before)}`
        : claim === 'fixed' ? `no case fails at ${at} and passes at ${o.head.slice(0, 12)}, so ${file} does not show the bug; add a case that fails on the old code`
          : `no case of ${file} runs at both ${at} and ${o.head.slice(0, 12)}`);
    }
    if (cases.length < (target.several ?? 1)) return no(`one review reported ${target.several} findings under ${target.finding}, and only ${list(cases)} ${claim === 'fixed' ? 'fails' : 'passes'} at ${at}; add a case for each`);
    fs.mkdirSync(o.keep, { recursive: true, mode: 0o700 });
    const save = (side: 'before' | 'after', r: Ran, commit: string, tree: string): ProofSide => {
      const output = r.output.slice(-MAX_OUTPUT), to = path.join(o.keep, `${sha256(`${target.finding}\0${commit}\0${tree}`).slice(0, 12)}-${side}.txt`);
      fs.writeFileSync(to, output, { mode: 0o600 });
      return { commit, tree, failed: r.failed, passed: r.passed, output: to, output_sha256: sha256(output) };
    };
    return { ok: true, proof: {
      skill: FINDING_PROOF, schema: 1, timestamp: new Date().toISOString(), finding: target.finding, claim,
      test: { file, sha256: sha256(fs.readFileSync(path.join(dirs.after, file))), cases }, command: after.argv,
      before: save('before', before, target.commit, target.tree), after: save('after', after, o.head, headTree),
    } };
  });
}

/** Run `test` on `main` and at `head` to show a problem the change leaves behind is no worse: every case that passes on `main` still passes, and at least one does. */
export function noWorse(root: string, env: Env, o: { main: string; head: string; test: string }): { ok: true; file: string; cases: string[] } | Refused {
  const tree = git(root, ['rev-parse', '--verify', '--quiet', `${o.main}^{tree}`]).out.trim(), here = o.head.slice(0, 12), main = o.main.slice(0, 12);
  return onBothSides(root, env, { older: { commit: o.main, tree, paths: [] }, test: o.test, head: o.head }, ({ file, run }) => {
    const no = (why: string): Refused => ({ ok: false, why });
    const before = run('before'), after = run('after');
    if (!before || !after) return no(`gstack cannot run ${file}: ${CANNOT_RUN}`);
    const lost = before.passed.filter(n => !after.passed.includes(n)), cases = before.passed.filter(n => after.passed.includes(n));
    if (lost.length) return no(`the problem got worse: ${list(lost)} passes on ${main} and not at ${here}:\n${tail(after)}`);
    if (after.failed.length) return no(`${list(after.failed)} fails at ${here}, so ${file} does not describe the problem as it is there:\n${tail(after)}`);
    if (before.unloaded || !cases.length) return no(`no case of ${file} runs and passes on ${main}, so nothing was compared:\n${tail(before)}`);
    return { ok: true as const, file, cases };
  });
}

export type RulingRun = { result: 'pass' | 'fail' | 'cannot-run'; why: string };
/** Run the test a ruling names at `head`, as its file was when the ruling was made, so an edited test cannot stand in for the fix. */
export function rulingTest(root: string, env: Env, o: { test: string; ruled: string; head: string; finding: string }): RulingRun {
  const file = path.posix.normalize(o.test.replace(/\\/g, '/').replace(/^\.\//, '')), here = o.head.slice(0, 12);
  const another = `gstack-review-log --fixed '${o.finding}' --test <test file>`, cannot = (why: string): RulingRun => ({ result: 'cannot-run', why });
  const blob = (at: string) => git(root, ['rev-parse', '--verify', '--quiet', `${at}:${file}`]).out.trim();
  if (!blob(o.head)) return cannot(blob(o.ruled) ? `${file} is gone from ${here}; put it back, or record another test: ${another}` : `${file} is not a file in this repository; record a test file gstack can run: ${another}`);
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsp-'))), dir = path.join(scratch, 'after');
  try {
    const failed = checkOut(root, dir, o.head, git(root, ['rev-parse', `${o.head}^{tree}`]).out.trim());
    if (failed) return cannot(`gstack cannot check ${here} out (${failed}); fix that, then run gstack-ship-queue ready again`);
    const edited = !!blob(o.ruled) && blob(o.ruled) !== blob(o.head);
    if (edited && !git(dir, ['--literal-pathspecs', 'checkout', '--quiet', o.ruled, '--', file]).ok) return cannot(`gstack cannot read ${file} as it was at ${o.ruled.slice(0, 12)}; fetch that commit, then run gstack-ship-queue ready again`);
    linkDependencies(root, dir);
    const ran = runTest(dir, file, scratch, env), as = edited ? ` (${file} as it was at ${o.ruled.slice(0, 12)}, because it changed since)` : '';
    if (!ran) return cannot(`${CANNOT_RUN}; record one of those: ${another}`);
    if (ran.failed.length) return { result: 'fail', why: `${list(ran.failed)} fail${ran.failed.length === 1 ? 's' : ''}${as}; put the fix back, or record a test of the new code: ${another}` };
    if (ran.unloaded) return cannot(/ENOENT|not found|Cannot find|ERR_MODULE_NOT_FOUND|ModuleNotFoundError|No module named/.test(ran.output) ? `something it needs is missing on this machine${as}; install this repository's dependencies, then run gstack-ship-queue ready again:\n${tail(ran)}` : `it reported no result${as}; run it yourself to see why:\n${tail(ran)}`);
    if (!ran.passed.length) return cannot(`it ran no case${as}; record a test that runs one: ${another}`);
    return { result: 'pass', why: '' };
  } finally {
    git(root, ['worktree', 'remove', '--force', dir]);
    fs.rmSync(scratch, { recursive: true, force: true });
    git(root, ['worktree', 'prune']);
  }
}

export interface ClosedByTest { finding: string; said: string; test: string; cases: string[]; failed_at: string; passed_at: string }
/** A closed finding beside the test that closed it, as public text may carry it: a security finding keeps its location and wording in the review log. */
export function closedByTest(finding: string, summary: string, p: FindingProof): ClosedByTest {
  const at = { failed_at: p.claim === 'fixed' ? p.before.commit : '', passed_at: p.after.commit };
  if (isSecurityFinding(finding)) return { finding: REDACTED_FINDING, said: REDACTED_REASON, test: REDACTED_WORDS, cases: [], ...at };
  return { finding, said: summary.replace(/\s+/g, ' ').trim().slice(0, 300), test: p.test.file, cases: p.test.cases.slice(0, 5), ...at };
}
export const closedByTestLine = (c: ClosedByTest): string =>
  `Closed by test: ${c.finding}: ${c.said} | ${c.test}${c.cases.length ? ` ${c.cases.map(n => JSON.stringify(n)).join(', ')}` : ''} ${c.failed_at ? `fails at ${c.failed_at.slice(0, 12)}` : 'passes where it was raised'} and passes at ${c.passed_at.slice(0, 12)}`;

const names = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** Whether a saved row shows what it claims about a finding raised on `raised`; the caller checks that its later side still holds. */
export function provesFinding(row: Record<string, any>, raised: { commit: string; tree: string }): boolean {
  const { before, after, test, claim = 'fixed' } = row, cases = names(test?.cases);
  if (row.skill !== FINDING_PROOF || row.schema !== 1 || !before || !after || !cases.length || before.commit !== raised.commit || before.tree !== raised.tree || names(after.failed).length) return false;
  if (!cases.every(c => names(after.passed).includes(c) && names(claim === 'fixed' ? before.failed : before.passed).includes(c)) || (claim !== 'fixed' && names(before.failed).length)) return false;
  return [before, after].every(side => {
    try { return sha256(fs.readFileSync(String(side.output))) === side.output_sha256; } catch { return true; }
  });
}
