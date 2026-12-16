/**
 * pregate check `lanes` (tier 1, tests stage): the touched files map to test
 * files (lib/pregate/lane-selection.ts); the local ones run under
 * `set -o pipefail` with the exit code and the runner's own summary judged
 * (zero tests ran is a failure, exit 0 or not); platform lanes this machine
 * cannot run become persisted `requires-remote` obligations. A touched file
 * with no lane is `FAIL lanes — <file> has no test lane` once the policy
 * declares lanes (a `dependencies`, `empty_lanes`, `selection` or `local` key); with no policy
 * anywhere, or one that declares neither (a timeout-only file), it is the
 * `warn` PREGATE_NO_POLICY with a starter printed (lib/pregate/starter.ts),
 * never a pass either way. `warn: ["lanes"]` downgrades only that condition:
 * the selected tests still run and a red lane stays `fail` (GST-775).
 * Markdown no test depends on is the docs/no-tests empty lane instead
 * (lib/pregate/docs-lane.ts): it does not fail, and unmapped code still does.
 * A release manifest whose diff against the merge base changes only version
 * values is waived as version-stamp-only (lib/pregate/stamp-only.ts) and named
 * on its own line; any other change to it still needs a lane.
 * A removed test (deleted, or a rename's old name) no remaining test selects
 * owes no lane when nothing remaining imports it, and is named on its own
 * `removed (no lane owed)` line; it runs the tests of files that still name it,
 * and a deleted test runs its owning suite or names the files that lost their
 * last test (issue #3529). Any other removal owes what an edit owes.
 * A test that reads the file still selects that test.
 * Under `--from-run <run>` the selected local test files a verified Free Tests
 * run on this exact tree lists count as passed (recorded as `from_run` with the
 * run receipt) and only the rest run; a refused run runs everything.
 * Incidents: p0-4-pipe-hidden-failure (`false | tail` read as green),
 * p0-4-windows-lane-unrun (a Windows-only change merged with its lane unrun).
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { baseInputs, defaultScratchRoot, sha256 } from '../context';
import { PREGATE_CONFIG_PATH } from '../config';
import { classifyCommandEnvironment, classifyEnvironment, environmentLine, environmentResult, launchCause } from '../environment';
import { IsolationAbortError, isIsolatedBinaryAvailable, isolatedProbeEnv, isolatedTmpParent, runIsolatedCommandSync, type IsolationConfig, type IsolationRefusal } from '../isolation';
import { checkScratch } from '../run-scratch';
import { starterPolicy } from '../starter';
import { isDeviceDart, listRepoFiles, readRepoFile } from '../import-graph';
import { docsOnlyLane } from '../docs-only-lane';
import { selectLanes, type Selection } from '../lane-selection';
import { playwrightSpec } from '../playwright-spec';
import { launchRuntime } from '../runtime';
import { cargoModel, type CargoModel } from '../rust';
import { hasCountedFailure, parseSummary, sumFailedCounts, type RunnerSummary } from '../summary';
import { adapterFor, PIPEFAIL, readFailureExcerpt, readRange, STALL_IDLE, supervise, type Counter, type Supervised } from '../supervise';
import { ranFiles, runChanged, runReceiptFields, verifyFromRun, type RunProfile } from '../../run-evidence';
import { WINDOWS_BASH_ARG_MAX } from '../../script-invocation';
import { matchesAny } from '../../ship-policy';
import { testFileArgs } from '../../test-paths';
import type { CheckDef, CheckResult, PregateContext, RemoteObligation } from '../types';

/** The runner a `.py`-only selection gets; it needs the pytest module importable by python3 (`pytestMissing`). */
const PYTEST = 'python3 -m pytest {files}';

/** The test command with `{files}`; detected from the repo when the config does not name one. The repo's bun, vitest or jest claims JS/TS files only; JS files that all load `node:test` get `node --test` ahead of vitest and jest, which find no suite in them, while bun runs them itself. */
export function detectRunner(ctx: Pick<PregateContext, 'config' | 'repoRoot'> & { env?: NodeJS.ProcessEnv; isolation?: IsolationConfig }, files: readonly string[]): string | null {
  if (ctx.config.runner) return ctx.config.runner;
  const has = (f: string) => fs.existsSync(path.join(ctx.repoRoot, f));
  let pkg: { devDependencies?: Record<string, string>; dependencies?: Record<string, string>; scripts?: Record<string, string> } = {};
  try { pkg = JSON.parse(fs.readFileSync(path.join(ctx.repoRoot, 'package.json'), 'utf8')); } catch { /* no package.json */ }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const jsts = files.every(f => /\.[cm]?[jt]sx?$/.test(f));
  if (jsts && (has('bunfig.toml') || has('bun.lock') || has('bun.lockb'))) return 'bun test {files}';
  if (files.length && files.every(f => /\.[cm]?js$/.test(f) && importsNodeTest(readRepoFile(ctx.repoRoot, f) ?? ''))) return 'node --test {files}';
  if (jsts && deps.vitest) return 'npx vitest run {files}';
  if (jsts && deps.jest) return 'npx jest {files}';
  if (files.every(f => /\.py$/.test(f)) && files.length) return PYTEST;
  if (files.every(f => /\.[cm]?js$/.test(f)) && files.length) return 'node --test {files}';
  const hasBun = ctx.isolation?.enabled ? isIsolatedBinaryAvailable('bun', ctx.env ?? process.env, ctx.repoRoot) : !!Bun.which('bun');
  if (files.every(f => /\.[cm]?[jt]sx?$/.test(f)) && files.length && hasBun) return 'bun test {files}';
  return null;
}

/** One runner invocation: `files` relative to `cwd` (repo-relative, `''` for the root). */
export interface RunGroup { runner: string; cwd: string; files: string[] }

/** The nearest directory at or above `file` holding `marker`, repo-relative; null when none does. `seen` memoises per directory (one map per marker). */
function nearestRoot(repoRoot: string, file: string, marker: string, seen: Map<string, string | null>): string | null {
  const walked: string[] = [];
  let found: string | null = null;
  for (let d = path.posix.dirname(file); ; d = path.posix.dirname(d)) {
    const rel = d === '.' ? '' : d;
    if (seen.has(rel)) { found = seen.get(rel)!; break; }
    walked.push(rel);
    if (fs.existsSync(path.join(repoRoot, rel, marker))) { found = rel; break; }
    if (d === '.' || d === '/' || d === '') break;
  }
  for (const w of walked) seen.set(w, found);
  return found;
}

/** The nearest directory at or above `file` holding a pubspec.yaml, repo-relative; null outside any Dart package. */
function dartRoot(repoRoot: string, file: string, seen: Map<string, string | null>): string | null { return nearestRoot(repoRoot, file, 'pubspec.yaml', seen); }

/** An fvm pin (`.fvmrc` or `.fvm/fvm_config.json`) at the package root `root` or any ancestor up to the repo root. */
function fvmPinned(repoRoot: string, root: string): boolean {
  for (let d = root; ; d = path.posix.dirname(d)) {
    const dir = path.join(repoRoot, d === '.' ? '' : d);
    if (fs.existsSync(path.join(dir, '.fvmrc')) || fs.existsSync(path.join(dir, '.fvm', 'fvm_config.json'))) return true;
    if (d === '' || d === '.' || d === '/') return false;
  }
}

/** Whether any Dart file among `files` sits in a package that fvm pins (the missing-SDK hint offers fvm only then). */
function fvmPinnedFor(repoRoot: string, files: readonly string[]): boolean {
  const seen = new Map<string, string | null>();
  return files.some(f => { const root = f.endsWith('.dart') ? dartRoot(repoRoot, f, seen) : null; return root !== null && fvmPinned(repoRoot, root); });
}

/** Whether `bin` is on the PATH of `env` (or executable by uid 65534 under isolation). */
const onPath = (bin: string, env: NodeJS.ProcessEnv, isolation?: IsolationConfig, hostEnv?: NodeJS.ProcessEnv, cwd?: string) =>
  isolation?.enabled ? isIsolatedBinaryAvailable(bin, hostEnv ?? env, cwd) : !!Bun.which(bin, { PATH: env.PATH ?? '' });

/**
 * `flutter test` for a package on the Flutter SDK, else `dart test`; through fvm
 * when the package or an ancestor up to the repo root pins one and fvm is on PATH. `missing` names the tool when
 * neither fvm nor the SDK is on PATH, so the lane is incomplete rather than a
 * test failure (exit 127).
 */
export function dartRunner(repoRoot: string, root: string, env: NodeJS.ProcessEnv, isolation?: IsolationConfig, hostEnv?: NodeJS.ProcessEnv): { runner: string } | { missing: string } {
  const pubspec = readRepoFile(repoRoot, path.posix.join(root, 'pubspec.yaml')) ?? '';
  // `sdk: flutter` (the key optionally quoted) under any dependency name (flutter, flutter_test, ...), block style or inside a flow mapping a key opens, comments stripped.
  const tool = /^[ \t]*(['"]?)sdk\1:[ \t]*['"]?flutter\b|^[ \t]*[\w-]+:[ \t]*\{(?:[^\n]*[{,])?[ \t]*(['"]?)sdk\2:[ \t]*['"]?flutter\b/m.test(pubspec.replace(/(^|\s)#.*$/gm, '$1')) ? 'flutter' : 'dart';
  const pkgCwd = path.join(repoRoot, root);
  const fvm = fvmPinned(repoRoot, root) && onPath('fvm', env, isolation, hostEnv, pkgCwd);
  if (!fvm && !onPath(tool, env, isolation, hostEnv, pkgCwd)) return { missing: tool };
  return { runner: `${fvm ? 'fvm ' : ''}${tool} test {files}` };
}

/**
 * The tool `python3 -m pytest` lacks: `python3` off the PATH of `env`, or `pytest` when that python3, run from the repo root as the
 * runner is, cannot import it (a `pytest` script on PATH may belong to another interpreter); null when both are there, or when the
 * probe itself times out or dies, so the run decides.
 */
function pytestMissing(repoRoot: string, env: NodeJS.ProcessEnv, isolation?: IsolationConfig): { missing: string } | { isolationError: IsolationRefusal } | null {
  if (!isolation?.enabled) {
    const python = Bun.which('python3', { PATH: env.PATH ?? '' });
    if (!python) return { missing: 'python3' };
    const r = spawnSync(python, ['-c', 'import importlib.util, sys; sys.exit(3 if importlib.util.find_spec("pytest") is None else 0)'], { cwd: repoRoot, env, stdio: 'ignore', timeout: 10_000 });
    return r.status === 3 ? { missing: 'pytest' } : null;
  }
  if (!isIsolatedBinaryAvailable('python3', env, repoRoot)) return { missing: 'python3' };
  const r = runIsolatedCommandSync('python3', ['-I', '-c', 'import importlib.util, sys; sys.exit(3 if importlib.util.find_spec("pytest") is None else 0)'], { cwd: isolatedTmpParent(), env, timeoutMs: 10_000, isolation });
  if (r.isolationError) return { isolationError: r.isolationError };
  return r.status === 3 ? { missing: 'pytest' } : null;
}

/**
 * `cargo test -p <name>` for a crate (cargo runs a crate's tests, never a file list), or the missing tool when cargo is
 * not on PATH. The name comes from the repo's Cargo.toml and reaches a shell and the `{files}` expansion: a name outside
 * Cargo's grammar (letters, digits, `_`, `-`) gets no runner (null), and a valid one is still quoted like every file and cwd.
 */
function cargoRunner(name: string, env: NodeJS.ProcessEnv, isolation?: IsolationConfig, hostEnv?: NodeJS.ProcessEnv, cwd?: string): { runner: string } | { missing: string } | null {
  if (!/^[\p{ID_Continue}-]+$/u.test(name)) return null;
  return onPath('cargo', env, isolation, hostEnv, cwd) ? { runner: `cargo test -p ${quote(name)}` } : { missing: 'cargo' };
}

type PackageJson = { packageManager?: string; devDependencies?: Record<string, string>; dependencies?: Record<string, string>; scripts?: Record<string, string> };
function readPackageJson(repoRoot: string, dir: string): PackageJson | null {
  try { return JSON.parse(readRepoFile(repoRoot, path.posix.join(dir, 'package.json')) ?? 'null'); } catch { return null; }
}

const LOCKFILES: Array<[string, string]> = [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lock', 'bun'], ['bun.lockb', 'bun'], ['package-lock.json', 'npm'], ['npm-shrinkwrap.json', 'npm']];
const PM_EXEC: Record<string, string> = { pnpm: 'pnpm exec', yarn: 'yarn', bun: 'bun x', npm: 'npx' };

/** The package manager for a package: the first `packageManager` field or lockfile from its directory up to the repo root; npm when none. */
function packageManager(repoRoot: string, dir: string): string {
  for (let d = dir; ; d = path.posix.dirname(d)) {
    const rel = d === '.' ? '' : d;
    const declared = /^(pnpm|yarn|bun|npm)@/.exec(readPackageJson(repoRoot, rel)?.packageManager ?? '')?.[1];
    if (declared) return declared;
    const lock = LOCKFILES.find(([f]) => fs.existsSync(path.join(repoRoot, rel, f)));
    if (lock) return lock[1];
    if (rel === '') return 'npm';
  }
}

/**
 * The runner a nested package (not the repo root) declares for itself: vitest
 * or jest in its dependencies or its `test` script, through the package manager
 * its `packageManager` field or nearest lockfile names; null when it declares
 * neither, so its files stay with the root runner. `missing` names a package
 * manager that is not on PATH.
 */
function packageRunner(repoRoot: string, dir: string, env: NodeJS.ProcessEnv, isolation?: IsolationConfig, hostEnv?: NodeJS.ProcessEnv): { runner: string } | { missing: string } | null {
  const pkg = readPackageJson(repoRoot, dir);
  if (!pkg) return null;
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const script = pkg.scripts?.test ?? '';
  const tool = deps.vitest || /\bvitest\b/.test(script) ? 'vitest run' : deps.jest || /\bjest\b/.test(script) ? 'jest' : null;
  if (!tool) return null;
  const pm = packageManager(repoRoot, dir);
  const bin = pm === 'npm' ? 'npx' : pm;
  if (!onPath(bin, env, isolation, hostEnv, path.join(repoRoot, dir))) return { missing: bin };
  return { runner: `${PM_EXEC[pm]} ${tool} {files}` };
}

/** Whether a JS test is a node:test file: it loads `node:test` in a statement that starts a line (`import … from 'node:test'`, a bare import, or `require`) and loads neither vitest nor `@jest/globals`, whose runner owns it. Text that mentions a module mid-line, in a comment or in a template literal does not count. */
function importsNodeTest(text: string): boolean {
  const code = text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|`(?:\\[\s\S]|[^\\`])*`/g, '');
  const loads = (mod: string) => new RegExp(`^[\\t ]*(?:import(?=[\\s{*'"])[^'"\`;]*?|(?:const|let|var)\\b[^=\\n]*=[\\t ]*require\\([\\t ]*)['"](?:${mod})['"]`, 'm').test(code);
  return loads('node:test') && !loads('vitest|@jest/globals');
}
/** Playwright's own text when its browsers are not installed on this machine. */
const PLAYWRIGHT_NO_BROWSERS = /^.*(?:Executable doesn't exist at|download new browsers).*$/m;

/** The run plan: the groups that can run, the files no runner claims, tools missing from PATH, `.dart` files with no pubspec.yaml above, and the files a declared runner cannot run (not run, not counted as covered). */
export interface RunPlan { groups: RunGroup[]; unclaimed: string[]; missing: string[]; noPubspec: string[]; dropped?: string[]; isolationError?: IsolationRefusal }

/** The files a declared runner's test tool runs, by extension: JS/TS for `bun test`, `node --test`, `deno test`, vitest, jest, mocha, ava and playwright; `.py` for pytest. A tool counts as a whole command word (`./node_modules/.bin/jest` does, `tests/node/run.sh` does not). Null for any other command (a dispatcher such as `node scripts/run-tests.js` may run any language), or one naming both kinds: it takes every file. */
function declaredRunnerFiles(runner: string): RegExp | null {
  const js = /(?:^|[\s;&|(])(?:\S*\/)?(?:vitest|jest|mocha|ava|playwright|bun\s+test|node\s+--test|deno\s+test)(?=$|[\s;&|)])/.test(runner);
  const py = /(?:^|[\s;&|(])(?:\S*\/)?pytest(?=$|[\s;&|)])/.test(runner);
  return js === py ? null : js ? /\.[cm]?[jt]sx?$/ : /\.py$/;
}

/**
 * The invocations that run `files`. A declared runner takes every file its tool runs (`declaredRunnerFiles`); the rest are `dropped`. Otherwise
 * Dart tests run from their own package root (a sub-package's imports resolve
 * against its own pubspec); Rust tests run per crate as `cargo test -p <name>`
 * from the crate's workspace root; JS/TS tests owned by a nested package that
 * declares vitest or jest run from that package; a JS/TS test that imports
 * `@playwright/test`, or takes `test` from a local fixtures module built on it, runs through `playwright test` from its nearest package;
 * a `.js`, `.mjs` or `.cjs` test that loads `node:test` runs from the repo root with the runner `detectRunner` gives node:test files;
 * the rest go to the detected runner from the repo root, split by language
 * when no one runner fits them all (`.mjs` + `.py` runs both), and pytest only
 * when python3 can import it. Files no runner claims (a tool missing from PATH,
 * a `.dart` file outside any package, a `.rs` file outside any crate or in a
 * crate whose name Cargo would reject, no detected runner) are `unclaimed`: the lane is `incomplete`, never a pass.
 */
export function planRuns(ctx: PregateContext, files: readonly string[]): RunPlan {
  if (ctx.config.runner) {
    const runs = declaredRunnerFiles(ctx.config.runner);
    const taken = runs ? files.filter(f => runs.test(f)) : [...files];
    const dropped = files.filter(f => !taken.includes(f));
    return { groups: taken.length ? [{ runner: ctx.config.runner, cwd: '', files: taken }] : [], unclaimed: [], missing: [], noPubspec: [], ...(dropped.length ? { dropped } : {}) };
  }
  const groups: RunGroup[] = [];
  const dart = new Map<string, string[]>();
  const cargo = new Map<string, { name: string; cwd: string; files: string[] }>();
  const packages = new Map<string, string[]>();
  const playwright = new Map<string, string[]>();
  const seen = new Map<string, string | null>();
  const seenPackage = new Map<string, string | null>();
  let model: CargoModel | null = null;
  const pkgRunners = new Map<string, ReturnType<typeof packageRunner>>();
  const rest: string[] = [];
  const nodeTests: string[] = [];
  const noPubspec: string[] = [];
  const unclaimed: string[] = [];
  const probeEnv = ctx.isolation?.enabled ? isolatedProbeEnv(ctx.env) : ctx.env;
  const missing = new Set<string>();
  const add = <T>(map: Map<string, T[]>, key: string, value: T) => { let list = map.get(key); if (!list) map.set(key, (list = [])); list.push(value); };
  const under = (root: string, f: string) => (root ? f.slice(root.length + 1) : f);
  for (const f of files) {
    if (f.endsWith('.rs')) {
      model ??= cargoModel(listRepoFiles(ctx.repoRoot), rel => readRepoFile(ctx.repoRoot, rel));
      const crate = model.crateOf(f);
      const cwd = crate?.workspace ?? null;
      if (!crate || cwd === null) { unclaimed.push(f); continue; }
      const key = `${cwd}\0${crate.name}`;
      if (!cargo.has(key)) cargo.set(key, { name: crate.name, cwd, files: [] });
      cargo.get(key)!.files.push(under(cwd, f));
      continue;
    }
    const pkg = /\.[cm]?[jt]sx?$/.test(f) ? nearestRoot(ctx.repoRoot, f, 'package.json', seenPackage) : null;
    if (pkg !== null && playwrightSpec(ctx.repoRoot, f)) { add(playwright, pkg, under(pkg, f)); continue; }
    if (/\.[cm]?js$/.test(f) && importsNodeTest(readRepoFile(ctx.repoRoot, f) ?? '')) { nodeTests.push(f); continue; }
    if (pkg) {
      if (!pkgRunners.has(pkg)) pkgRunners.set(pkg, packageRunner(ctx.repoRoot, pkg, probeEnv, ctx.isolation, ctx.env));
      const r = pkgRunners.get(pkg);
      if (r && 'missing' in r) { missing.add(r.missing); unclaimed.push(f); continue; }
      if (r) { add(packages, pkg, under(pkg, f)); continue; }
    }
    if (!f.endsWith('.dart')) { rest.push(f); continue; }
    const root = dartRoot(ctx.repoRoot, f, seen);
    if (root === null) { noPubspec.push(f); continue; }
    add(dart, root, under(root, f));
  }
  for (const [root, list] of [...dart].sort(([a], [b]) => a.localeCompare(b))) {
    const r = dartRunner(ctx.repoRoot, root, probeEnv, ctx.isolation, ctx.env);
    if ('missing' in r) { missing.add(r.missing); unclaimed.push(...list.map(f => (root ? `${root}/${f}` : f))); } else groups.push({ runner: r.runner, cwd: root, files: list });
  }
  for (const [, c] of [...cargo].sort(([a], [b]) => a.localeCompare(b))) {
    const r = cargoRunner(c.name, probeEnv, ctx.isolation, ctx.env, path.join(ctx.repoRoot, c.cwd));
    if (r && 'runner' in r) { groups.push({ runner: r.runner, cwd: c.cwd, files: c.files }); continue; }
    if (r) missing.add(r.missing);
    unclaimed.push(...c.files.map(f => (c.cwd ? `${c.cwd}/${f}` : f)));
  }
  const language = (f: string) => (/\.py$/.test(f) ? 'py' : /\.[cm]?js$/.test(f) ? 'js' : /\.[cm]?[jt]sx?$/.test(f) ? 'ts' : f);
  const parts = [...(!rest.length ? [] : detectRunner(ctx, rest) ? [rest] : Map.groupBy(rest, language).values()), ...(nodeTests.length ? [nodeTests] : [])];
  const byRunner = new Map<string, string[]>();
  for (const part of parts) {
    const runner = detectRunner(ctx, part);
    const pyProbe = runner === PYTEST ? pytestMissing(ctx.repoRoot, ctx.env, ctx.isolation) : null;
    if (pyProbe && 'isolationError' in pyProbe) return { groups: [], unclaimed: [], missing: [], noPubspec: [], isolationError: pyProbe.isolationError };
    const lacking = pyProbe ? pyProbe.missing : null;
    if (lacking) missing.add(lacking);
    if (runner && !lacking) for (const f of part) add(byRunner, runner, f);
    else unclaimed.push(...part);
  }
  for (const [runner, list] of byRunner) groups.push({ runner, cwd: '', files: list });
  for (const [root, list] of [...packages].sort(([a], [b]) => a.localeCompare(b))) groups.push({ runner: (pkgRunners.get(root) as { runner: string }).runner, cwd: root, files: list });
  for (const [root, list] of [...playwright].sort(([a], [b]) => a.localeCompare(b))) {
    const pm = packageManager(ctx.repoRoot, root);
    const bin = pm === 'npm' ? 'npx' : pm;
    if (onPath(bin, probeEnv, ctx.isolation, ctx.env, path.join(ctx.repoRoot, root))) groups.push({ runner: `${PM_EXEC[pm]} playwright test --reporter=list {files}`, cwd: root, files: list });
    else { missing.add(bin); unclaimed.push(...list.map(f => (root ? `${root}/${f}` : f))); }
  }
  return { groups, unclaimed: [...unclaimed, ...noPubspec], missing: [...missing].sort(), noPubspec };
}

/** Why `plan` leaves files unrun: their count, the missing SDKs, `.dart` files outside any package, and the fix. */
function planGap(ctx: PregateContext, plan: RunPlan, total: number): Pick<CheckResult, 'code' | 'detail' | 'fix' | 'cause' | 'environment'> {
  const { unclaimed, missing, noPubspec } = plan;
  const detail = `no test runner detected for ${unclaimed.length} of ${total} selected file(s): ${unclaimed.slice(0, 8).join(' ')}${unclaimed.length > 8 ? ' …' : ''}${missing.length ? `; not on PATH: ${missing.join(', ')}` : ''}${noPubspec.length ? `; no pubspec.yaml above ${noPubspec.length} .dart file(s)` : ''}`;
  // A tool missing from PATH is this machine's gap, not the diff's; no runner declared or no pubspec is the repo's.
  if (missing.length) return { code: 'PREGATE_ENVIRONMENT', cause: 'environment', environment: launchCause('missing-binary', `not on PATH: ${missing.join(', ')}`), detail, fix: `install ${missing.join(' and ')}${fvmPinnedFor(ctx.repoRoot, unclaimed) ? ' (or fvm, which this repo pins)' : ''} on this machine and rerun, or run the lane remotely; the diff is not at fault` };
  const fix = noPubspec.length ? `commit the Dart package's pubspec.yaml, or declare \`runner\` (with {files}) in ${ctx.configFile}`
    : `declare \`runner\` (with {files}) in ${ctx.configFile}`;
  return { code: 'PREGATE_INCOMPLETE', detail, fix };
}

export { parseSummary, type RunnerSummary };

interface LocalRun { exit: number | null; outcome: Supervised['outcome']; signal: string | null; observedStart: boolean; executed: number | null; skipped: number | null; failed: number | null; emptyZero?: boolean; zeroCommand?: string; skippedParts?: Array<{ files: string[]; skipped: number }>; tail: string[]; start: number; end: number; runner: string; cwd?: string; command: string; files: string[]; lastFile: string | null; ms: number; error?: string; noBrowsers?: string }

const quote = (f: string) => `'${f.replace(/'/g, `'\\''`)}'`;

/**
 * Bytes of quoted file arguments one runner process may take (unlimited without a {files} placeholder: `cargo test -p`).
 * supervise passes PIPEFAIL plus the command as one `bash -c` argument: Linux caps one execve argument at 128 KiB, POSIX
 * caps argv plus environment (ARG_MAX), and Git Bash on Windows keeps its first 8,186 characters only (#4773).
 */
export function argBudget(runner: string, env: NodeJS.ProcessEnv, platform = process.platform): number {
  const envBytes = Object.entries(env).reduce((n, [k, v]) => n + Buffer.byteLength(`${k}=${v ?? ''}`) + 9, 0);
  const cap = platform === 'win32' ? WINDOWS_BASH_ARG_MAX : Math.min(96 * 1024, 1024 * 1024 - 64 * 1024 - envBytes);
  return runner.includes('{files}') ? cap - Buffer.byteLength(PIPEFAIL) - Buffer.byteLength(runner) - 512 : Infinity;
}

/** `args` split in order into chunks whose quoted, space-joined text fits `budget` bytes; an argument over it runs alone. */
export function argChunks(args: readonly string[], budget: number): string[][] {
  const chunks: string[][] = [];
  let size = 0;
  for (const a of args) {
    const n = Buffer.byteLength(quote(a)) + 1;
    if (!chunks.length || size + n > budget) { chunks.push([]); size = 0; }
    chunks.at(-1)!.push(a);
    size += n;
  }
  return chunks;
}

async function runOnce(ctx: PregateContext, env: NodeJS.ProcessEnv, g: RunGroup, files: string[], log: string, counter: Counter): Promise<LocalRun> {
  // playwright test reads each file argument as a case-insensitive regex: escape it and anchor it to a path segment, so `a[1].spec.ts` runs that file, not `a1.spec.ts`.
  const args = /(?<![\w-])playwright\s+test(?![\w-])/.test(g.runner) ? files.map(f => `(?:^|/)${f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) : testFileArgs(g.runner, files);
  const runEnv = { ...env, CI: env.CI ?? '1' };
  // A file list over the argument limits (#4424: E2BIG on Linux) runs as chunks in sequence under the group's one deadline, read back as one run:
  // the first unfinished, else the first non-zero chunk decides; counts add up; a chunk that did not finish ends the group, as a killed runner would.
  const deadline = Date.now() + ctx.timeoutMs;
  const parts: LocalRun[] = [];
  let at = 0;
  for (const chunk of argChunks(args, argBudget(g.runner, runEnv))) {
    const part = files.slice(at, at += chunk.length);
    const joined = chunk.map(quote).join(' ');
    const run = g.runner.replace('{files}', () => joined);
    const shown = g.cwd ? part.map(f => `${g.cwd}/${f}`) : part;
    const r = await supervise({ command: run, cwd: path.join(ctx.repoRoot, g.cwd), env: runEnv, log, deadline, stallMs: ctx.stallTimeoutMs, label: `lanes (${shown.length === 1 ? shown[0] : `${shown.length} files`})`, files: part, adapter: adapterFor(g.runner), counter, progress: ctx.progress, ...(ctx.isolation ? { isolation: ctx.isolation } : {}) });
    const output = readRange(log, r.start, r.end);
    const summary = parseSummary(output, g.runner);
    const noBrowsers = /(?<![\w-])playwright\s+test(?![\w-])/.test(g.runner) ? PLAYWRIGHT_NO_BROWSERS.exec(output)?.[0].trim().slice(0, 200) : undefined;
    const cmd = g.cwd ? `(cd ${quote(g.cwd)} && ${run})` : run;
    const emptyZero = summary.executed === 0 && (summary.skipped ?? 0) === 0;
    const skippedParts = summary.executed === 0 && (summary.skipped ?? 0) > 0 ? [{ files: shown, skipped: summary.skipped! }] : undefined;
    parts.push({ ...(noBrowsers ? { noBrowsers } : {}), exit: r.exit, outcome: r.outcome, signal: r.signal, observedStart: r.observedStart, ...summary, ...(emptyZero ? { emptyZero: true, zeroCommand: cmd } : {}), ...(skippedParts ? { skippedParts } : {}), tail: readFailureExcerpt(log, r.start, r.end, 25), start: r.start, end: r.end, runner: g.runner, cwd: g.cwd, command: cmd, files: shown, lastFile: r.lastFile && g.cwd ? `${g.cwd}/${r.lastFile}` : r.lastFile, ms: r.ms, ...(r.error ? { error: r.error } : {}) });
    if (r.exit === null) break;
  }
  if (parts.length === 1) return parts[0]!;
  const emptyZeroPart = parts.find(p => p.emptyZero);
  const failedPart = parts.find(p => p.exit === null) ?? parts.find(p => p.exit !== 0) ?? parts.find(hasCountedFailure);
  const bad = failedPart ?? emptyZeroPart ?? parts.at(-1)!;
  const sumExecuted = () => (parts.some(p => p.executed === null) ? null : parts.reduce((n, p) => n + (p.executed as number), 0));
  const skipped = parts.some(p => p.skipped !== null) ? parts.reduce((n, p) => n + (p.skipped ?? 0), 0) : null;
  const skippedParts = parts.flatMap(p => p.skippedParts ?? []);
  return { ...(parts.every(p => p.noBrowsers) ? { noBrowsers: parts[0]!.noBrowsers } : {}), exit: bad.exit, outcome: bad.outcome, signal: bad.signal, observedStart: parts.some(p => p.observedStart), executed: !failedPart && emptyZeroPart ? 0 : sumExecuted(), skipped, failed: sumFailedCounts(parts), ...(!failedPart && emptyZeroPart ? { emptyZero: true, zeroCommand: emptyZeroPart.zeroCommand ?? emptyZeroPart.command } : {}), ...(skippedParts.length ? { skippedParts } : {}), tail: bad.tail, start: bad.start, end: bad.end, runner: g.runner, cwd: g.cwd, command: parts.map(p => p.command).join(' && '), files: parts.flatMap(p => p.files), lastFile: bad.lastFile, ms: parts.reduce((n, p) => n + p.ms, 0), ...(bad.error ? { error: bad.error } : {}) };
}

/**
 * Per run group (a Dart package from its own root, the rest from the repo
 * root): unit files in one runner process, then each serial-pattern file in
 * its own (a serial file shares process-wide state: a module mock, an env
 * mutation). `--timeout` bounds each runner process; the stall timeout
 * catches a silent one. A stalled or timed-out group is killed and the next
 * one runs. The first unfinished, then the first non-zero run decides the
 * exit; counts add up only when every run reported a summary, and any run
 * that reported 0 tests makes the whole lane zero-run (another package's
 * count must not hide it).
 */
async function runLocal(ctx: PregateContext, env: NodeJS.ProcessEnv, groups: RunGroup[]) {
  const dir = checkScratch(ctx.scratch, 'lanes');
  const log = path.join(dir, 'lanes.log');
  fs.writeFileSync(log, '', { mode: 0o600 });
  const counter: Counter = { done: 0, total: groups.reduce((n, g) => n + g.files.length, 0) };
  const runs: LocalRun[] = [];
  const groupRuns: LocalRun[][] = [];
  let serialCount = 0;
  for (const g of groups) {
    const serial = g.files.filter(f => matchesAny(ctx.config.serial_patterns, g.cwd ? `${g.cwd}/${f}` : f));
    const unit = g.files.filter(f => !serial.includes(f));
    serialCount += serial.length;
    const gRuns: LocalRun[] = [];
    for (const files of [...(unit.length ? [unit] : []), ...serial.map(f => [f])]) { const r = await runOnce(ctx, env, g, files, log, counter); runs.push(r); gRuns.push(r); }
    groupRuns.push(gRuns);
  }
  const bad = runs.find(r => r.exit === null) ?? runs.find(r => r.exit !== 0) ?? runs.find(hasCountedFailure);
  const sumExecuted = (list: LocalRun[]) => (list.some(r => r.executed === null) ? null : list.reduce((n, r) => n + (r.executed as number), 0));
  const emptyZero = runs.find(r => r.emptyZero);
  const zeroGroup = !emptyZero ? groupRuns.find(g => sumExecuted(g) === 0) : undefined;
  const zero = emptyZero ?? zeroGroup?.find(r => r.executed === 0);
  const skipped = runs.some(r => r.skipped !== null) ? runs.reduce((n, r) => n + (r.skipped ?? 0), 0) : null;
  const skippedParts = runs.flatMap(r => r.skippedParts ?? []);
  const chosen = bad ?? zero ?? runs[runs.length - 1]!;
  return { runs, bad, exit: bad ? bad.exit : 0, executed: !bad && zero ? 0 : sumExecuted(runs), skipped, skippedParts, zero: zero?.zeroCommand ?? zero?.command, zeroSkipped: zeroGroup ? zeroGroup.reduce((n, r) => n + (r.skipped ?? 0), 0) : 0, failed: sumFailedCounts(runs), log, range: { start: chosen.start, end: chosen.end }, tail: chosen.tail, command: runs.map(r => r.command).join(' && '), serial: serialCount };
}

/** Why the local lane did not finish: a stall, a runner process past --timeout or a launch failure, with the last file started. */
function unfinished(ctx: PregateContext, r: Awaited<ReturnType<typeof runLocal>>, total: number): Pick<CheckResult, 'code' | 'detail' | 'fix' | 'environment'> {
  const stalled = r.runs.filter(x => x.outcome === 'stalled');
  const timedOut = r.runs.filter(x => x.outcome === 'timeout');
  const finishedFailed = sumFailedCounts(r.runs.filter(x => x.outcome === 'exited'));
  const rest = finishedFailed ? `; ${finishedFailed} failed` : '';
  if (stalled.length) {
    return { code: 'PREGATE_STALLED', detail: `no test output for ${ctx.stallTimeoutMs / 1000} s${STALL_IDLE}; process tree killed; last file started: ${stalled.map(x => x.lastFile ?? `(none reported; ${x.files.length} file(s))`).join(', ')}${rest}`, fix: `read ${r.log} for the stalled file; fix the hang, or raise --stall-timeout (stall_timeout_s in ${ctx.configFile}; 0 disables) for a test that waits quietly for longer` };
  }
  const launch = r.runs.find(x => x.outcome === 'spawn-failed');
  if (launch) {
    const environment = { ...(classifyEnvironment(launch.error ?? '', null) ?? launchCause('missing-binary', launch.error ?? 'the runner could not be started')), proof: 'launch' as const };
    return { environment, detail: `the runner could not be launched (${total} files${rest}): ${environment.evidence}` };
  }
  if (!timedOut.length) {
    // The runner started and died without an exit code (a signal: OOM kill, SIGSEGV, an outside kill): incomplete, not the machine's missing binary.
    const killed = r.runs.find(x => x.outcome === 'exited' && x.exit === null);
    return { code: 'PREGATE_INCOMPLETE', detail: `the runner process ended without an exit code (killed by ${killed?.signal ?? 'a signal'}; ${total} files; last file started: ${killed?.lastFile ?? 'none reported'}${rest})`, fix: `read ${r.log}; a runner killed by a signal (out of memory, an outside kill) never passes; rerun, or split the selection` };
  }
  return { code: 'PREGATE_INCOMPLETE', detail: `a runner process timed out after ${ctx.timeoutMs} ms (${ctx.timeoutSource ?? '--timeout'} applies to each runner process; ${total} files; last file started: ${timedOut.map(x => x.lastFile ?? `(none reported; ${x.files.length} file(s))`).join(', ')}${rest})`, fix: 'raise --timeout or --step-timeout, or split the selection; a timed-out lane never passes' };
}

/** How a touched file with no lane is judged: the no-policy warning, the `warn: ["lanes"]` downgrade, or the hard PREGATE_NO_LANE. */
type NoLaneMode = 'no-policy' | 'warned' | 'strict';

function describe(ctx: PregateContext, sel: Selection, mode: NoLaneMode): string[] {
  const lines = !sel.noLane.length ? []
    : mode === 'warned' ? sel.noLane.map(f => `WARN lanes — ${f} has no test lane (warn: ["lanes"] in ${ctx.configLabel}; the selected tests are still judged)`)
    : mode === 'strict' ? sel.noLane.map(f => `FAIL lanes — ${f} has no test lane`)
    : ctx.configKind === 'none' ? [`no policy: ${sel.noLane.join(' ')} have no test lane (a warning under no policy; the starter below maps them)`]
    : [`no lane policy: ${sel.noLane.join(' ')} have no test lane (a warning while ${ctx.configLabel} declares no dependencies, empty_lanes, selection or local; the starter below maps them)`];
  for (const r of sel.removed) lines.push(`removed (no lane owed): ${r.file} — ${r.note}`);
  if (sel.emptyLane.length) lines.push(`docs/no-tests (empty lane): ${sel.emptyLane.join(' ')}`);
  if (sel.inert.length) lines.push(`no-tests (assets and tool config): ${sel.inert.join(' ')}`);
  for (const d of sel.declaredTier) lines.push(`declared test tree ${d.glob}: ${d.tests.length} test file(s) not run in the local lane (${d.source === 'local_skip' ? 'listed in local_skip' : 'declared []'} in ${ctx.configLabel}; the repo runs them in their own tier)`);
  for (const k of sel.localSkipKept) lines.push(`local_skip ${k.glob}: ${k.tests.length} selected test file(s) under it are not Playwright specs, so local_skip keeps them in the local lane (${k.tests.slice(0, 8).join(' ')}${k.tests.length > 8 ? ' …' : ''})`);
  if (sel.stampOnly.length) lines.push(`version-stamp-only (no lane needed): ${sel.stampOnly.join(' ')} — only version values changed against the merge base; a manifest whose other content changed still needs a lane`);
  for (const r of sel.remote) lines.push(`requires-remote ${r.lane} (${r.platform}): ${r.tests.length} test(s) — ${r.tests.slice(0, 8).join(' ')}${r.tests.length > 8 ? ' …' : ''}`);
  lines.push(`Tiers ran: ${sel.tiersRan.join(' ') || '(none)'}; requires-remote: ${[...new Set(sel.remote.map(r => r.platform))].join(' ') || 'none'}`);
  return lines;
}

export const SMALL_MACHINE_CORES = 8;
const GSTACK_ROOT = path.resolve(import.meta.dir, '..', '..', '..');

/**
 * The small-machine obligation: the repo's declared `remote_gate`, else the
 * configured test backend running this selection through gstack's Ubicloud
 * runner (that command prints no PREGATE_REMOTE line, so only `clear` with a
 * run URL discharges it).
 */
function remoteObligation(ctx: PregateContext, sel: Selection): RemoteObligation {
  const declared = ctx.config.remote_gate;
  const command = declared ?? backendCommand(ctx, sel.gateTests);
  const [workflow, job] = declared ? REMOTE_GATE_LANE.split('/') as [string, string] : ['test_backend', ctx.testBackend];
  return { lane: `${workflow}/${job}`, platform: 'remote', workflow, job, tests: sel.gateTests, receipt: null, command };
}

/**
 * The test backend's command: gstack's Ubicloud runner, with the selected files in a setup script that writes them one per line
 * on the VM. The command reaches the VM as one argument and Linux caps one argument at 128 KiB (#4424), so the list never goes in
 * it. The script lives under the state root, named by its content, so the same selection prints the same command every run and a
 * same-tree clear still matches it; an unwritable state root keeps it in this run's scratch. A path the one-per-line list can't
 * hold (a newline, or the list's end marker) keeps the quoted inline form, so no path can end the list early and run as shell.
 */
function backendCommand(ctx: PregateContext, files: readonly string[]): string {
  const ubi = `${GSTACK_ROOT}/scripts/ubicloud/ubi-runner.sh run --src ${quote(ctx.repoRoot)}`;
  const runner = detectRunner(ctx, files);
  if (!runner) return `${ubi} -- ${quote('<test runner> <selected files>')}`;
  const args = testFileArgs(runner, files);
  if (args.some(f => f.includes('\n') || f === 'PREGATE_FILES')) return `${ubi} -- ${quote(runner.replace('{files}', () => args.map(quote).join(' ')))}`;
  const setup = `cat > ~/.pregate-files.txt <<'PREGATE_FILES'\n${args.map(f => `${f}\n`).join('')}PREGATE_FILES\n`;
  const name = `${sha256(setup).slice(0, 16)}.sh`;
  let file: string;
  try {
    const dir = path.join(path.dirname(defaultScratchRoot(ctx.repoRoot, ctx.env)), 'remote-files');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    file = path.join(dir, name);
    fs.writeFileSync(file, setup);
  } catch {
    file = path.join(checkScratch(ctx.scratch, 'remote'), name);
    fs.writeFileSync(file, setup);
  }
  return `${ubi} --setup ${quote(file)} -- ${quote(`mapfile -t PREGATE_FILES < ~/.pregate-files.txt && ${runner.replace('{files}', () => '"${PREGATE_FILES[@]}"')}`)}`;
}

export const REMOTE_GATE_LANE = 'pregate.json/remote_gate';
/** How many leading lines of a remote gate's output are read for an environment cause: its preamble, before any test output could stream. */
export const REMOTE_PREAMBLE_LINES = 40;
/** The `clear` command for an obligation: the remote gate's own output for remote_gate, a run URL otherwise. */
export const clearHint = (lane: string) => `gstack-pregate clear --remote ${lane} ${lane === REMOTE_GATE_LANE ? '--receipt <gate output file>' : '--run-url <url>'}`;
export interface RemoteReport { tree: string; tests: number; failed: number; spent?: string }

/** The last `PREGATE_REMOTE: tree=<tree> tests=<n> failed=<n> [spent=<usd>]` line in a remote gate's output. */
export function parseRemoteReport(output: string): RemoteReport | null {
  const m = [...output.matchAll(/^PREGATE_REMOTE: tree=(\S+) tests=(\d+) failed=(\d+)(?: spent=(\d+(?:\.\d+)?))?\s*$/gm)].pop();
  return m ? { tree: m[1]!, tests: Number(m[2]), failed: Number(m[3]), spent: m[4] } : null;
}

/** The tree-mismatch clause `--remote`, `clear --receipt` and the stamp-only substitution (lib/pregate/remote-receipt.ts) all open with. */
export const treeMismatch = (tested: string, tree: string) => `the remote gate tested tree ${tested.slice(0, 12)}, not ${tree.slice(0, 12)}`;

/** Why a remote gate report does not clear the obligation for `tree` (`--remote` and `clear --receipt`), or null when it does. */
export function remoteReportProblem(report: RemoteReport, tree: string): string | null {
  if (report.tree !== tree) return treeMismatch(report.tree, tree);
  if (report.tests === 0) return 'the remote gate reported 0 tests';
  if (report.failed > 0) return `the remote gate reported ${report.failed} failed of ${report.tests}`;
  return null;
}

/**
 * `--remote`: run the declared remote gate now, under the spend cap. The
 * gate gets PREGATE_TREE, PREGATE_FILES_FILE, PREGATE_SPEND_CAP_USD and
 * PREGATE_TIMEOUT_S (this run's per-process timeout, whole seconds) and
 * must print `PREGATE_REMOTE: tree=<tree> tests=<n> failed=<n> [spent=<usd>]`;
 * the obligation clears only when that tree is the tested tree, tests > 0,
 * failed = 0 and the gate exited 0. Anything else leaves it uncleared and
 * the check incomplete. The gate is bounded by that timeout only: a gate
 * that waits on CI is quiet by design, so the stall timer does not apply,
 * and its heartbeat names the gate's last output line.
 */
async function runRemote(ctx: PregateContext, sel: Selection, base: CheckResult): Promise<CheckResult> {
  const lines = base.lines ?? [];
  if (ctx.isolation?.enabled) return { ...base, status: 'incomplete', code: 'ISOLATION_UNSUPPORTED', detail: '--isolate-tests cannot be combined with --remote because the remote gate requires outbound network and cloud credentials', fix: 'run --remote without --isolate-tests, or run local lanes isolated without --remote' };
  if (!ctx.config.remote_gate) return { ...base, status: 'incomplete', code: 'PREGATE_INCOMPLETE', detail: `--remote runs only a declared remote gate; ${ctx.configLabel} has no remote_gate`, fix: `declare remote_gate (a command that prints PREGATE_REMOTE: tree=… tests=… failed=…) in ${ctx.configFile === PREGATE_CONFIG_PATH ? `${PREGATE_CONFIG_PATH} on the base branch` : ctx.configFile}, or run the tests locally without --remote` };
  const obligation = remoteObligation(ctx, sel);
  const cap = ctx.remote!.spendCapUsd;
  const dir = checkScratch(ctx.scratch, 'remote');
  const log = path.join(dir, 'remote.log');
  const filesFile = path.join(dir, 'files.txt');
  fs.writeFileSync(log, '', { mode: 0o600 });
  fs.writeFileSync(filesFile, sel.gateTests.join('\n') + '\n');
  const r = await supervise({ command: obligation.command!, cwd: ctx.repoRoot, env: { ...ctx.env, PREGATE_TREE: ctx.wtree, PREGATE_FILES_FILE: filesFile, PREGATE_SPEND_CAP_USD: String(cap), PREGATE_TIMEOUT_S: String(Math.floor(ctx.timeoutMs / 1000)) }, log, deadline: Date.now() + ctx.timeoutMs, stallMs: 0, lastLine: true, label: `remote gate ${obligation.lane}`, progress: ctx.progress });
  const output = readRange(log, r.start, r.end);
  const reported = parseRemoteReport(output);
  const spent = reported?.spent;
  const spend = `spend: spent ${spent ? `$${spent}` : '$0'}, reserved $0, unknown ${spent ? '$0' : `$${cap} (no spent= reported; counted at the cap)`} (cap $${cap})`;
  ctx.progress(`PREGATE_REMOTE_SPEND: ${spend.slice('spend: '.length)}`);
  const runLines = [...lines, `remote gate: ${obligation.command}`, `log: ${log}`, spend, ...output.trim().split('\n').slice(-15).map(l => `  ${l}`)];
  const inputs = { ...base.inputs, command: sha256(obligation.command!) };
  const why = r.outcome === 'timeout' ? `the remote gate did not finish (timed out after ${ctx.timeoutMs / 1000} s, ${ctx.timeoutSource})`
    : r.outcome !== 'exited' ? `the remote gate did not finish (${r.outcome})`
    : !reported ? `the remote gate exited ${r.exit} without a PREGATE_REMOTE: line`
    : remoteReportProblem(reported, ctx.wtree) ?? (r.exit !== 0 ? `the remote gate exited ${r.exit}` : null);
  // A gate that printed no report and names a quota, network or missing-tool error in its preamble never ran the tests: the environment, not the diff.
  // Only the gate's first lines are read (a VM refusal or a network error comes before any test streams); exit 127 counts only when the gate's own binary is off PATH.
  const environment = why && !reported && r.outcome !== 'timeout'
    ? r.outcome === 'spawn-failed' ? { ...(classifyEnvironment(r.error ?? '', null) ?? launchCause('missing-binary', r.error ?? 'the remote gate could not be started')), proof: 'launch' as const } : classifyCommandEnvironment(obligation.command!, output.split('\n').slice(0, REMOTE_PREAMBLE_LINES).join('\n'), r.exit, ctx.env)
    : null;
  if (environment) return environmentResult({ ...base, inputs, lines: runLines, remote: [...sel.remote, obligation] }, environment, `${why}; requires-remote ${obligation.lane} stays uncleared`);
  if (why) return { ...base, inputs, lines: runLines, status: 'incomplete', remote: [...sel.remote, obligation], code: 'PREGATE_INCOMPLETE', detail: `${why}; requires-remote ${obligation.lane} stays uncleared`, fix: `read ${log}; the obligation clears only on PREGATE_REMOTE: tree=${ctx.wtree.slice(0, 12)}… tests>0 failed=0 with exit 0` };
  const cleared = { ...obligation, receipt: `remote-gate tree=${ctx.wtree.slice(0, 12)} tests=${reported!.tests}`, cleared_by: `gstack-pregate --remote ${new Date().toISOString()}` };
  return { ...base, inputs, lines: runLines, status: 'requires-remote', remote: [...sel.remote, cleared], detail: `remote gate ${obligation.lane}: ${reported!.tests} tests, 0 failed on tree ${ctx.wtree.slice(0, 12)}; ${spend}` };
}

/** The lanes verdict for a selection: the selected tests run (locally, remotely or as obligations) and the result names the diff or the machine. */
async function runSelected(ctx: PregateContext, sel: Selection, base: CheckResult): Promise<CheckResult> {
  const { inputs, lines = [] } = base;
  if (sel.tests.length === 0) {
    const classes = [sel.emptyLane.length ? `${sel.emptyLane.length} documentation file(s)` : '', sel.inert.length ? `${sel.inert.length} asset or tool-config file(s)` : '', sel.stampOnly.length ? `${sel.stampOnly.length} version-stamp-only manifest(s)` : ''].filter(Boolean);
    const label = sel.emptyLane.length ? 'docs/no-tests' : sel.inert.length ? 'no-tests' : 'version-stamp-only';
    const detail = classes.length ? `${label}: ${classes.join(' and ')}; nothing touched selects a test`
      : ctx.touched.length ? 'nothing touched selects a test' : 'no touched files';
    return { ...base, detail };
  }
  if (ctx.remote && sel.gateTests.length) return runRemote(ctx, sel, base);
  const smallMachine = ctx.cores < SMALL_MACHINE_CORES && sel.gateTests.length > 0 && (ctx.config.remote_gate || ctx.testBackend !== 'local');
  if (smallMachine) {
    const obligation = remoteObligation(ctx, sel);
    const route = obligation.lane === REMOTE_GATE_LANE && ctx.config.remote_gate_runs && ctx.ciCarry !== false
      ? `a verified CI run at this tree clears it: push, then gstack-ci-carry wait --base ${ctx.base} and rerun gstack-pregate --allow-repo-commands (a pull_request run of a branch behind its base tested the merge, another tree: dispatch the workflow on the branch); or opt in to the VM: gstack-pregate --remote --spend-cap <usd> --allow-repo-commands`
      : `run it, then ${clearHint(obligation.lane)}, or gstack-pregate --remote --spend-cap <usd> --allow-repo-commands`;
    return { ...base, status: 'requires-remote', remote: [...sel.remote, obligation], lines: [...lines, `requires-remote ${obligation.lane}: ${ctx.cores} cores (under ${SMALL_MACHINE_CORES}); ${sel.gateTests.length} local test file(s) recorded for the remote gate, not run here`, `run: ${obligation.command}`], detail: `${sel.gateTests.length} local test file(s) recorded as requires-remote ${obligation.lane} (${ctx.cores} cores, under ${SMALL_MACHINE_CORES}); ${route}` };
  }
  if (!ctx.allowRepoCommands) return { ...base, status: 'incomplete', code: 'REPO_COMMANDS_NOT_ALLOWED', detail: `${sel.localTests.length} local test file(s) selected but not run (pass --allow-repo-commands)`, fix: 'rerun with --allow-repo-commands (what /ship passes)' };
  const tier = sel.declaredTier.reduce((n, d) => n + d.tests.length, 0);
  const tierNames = sel.declaredTier.map(d => d.glob).join(', ');
  const tierNote = tier ? `; ${tier} test file(s) in declared test trees not run here (CI tier: ${tierNames})` : '';
  if (sel.localTests.length === 0) return { ...base, status: sel.remote.length ? 'requires-remote' : 'pass', detail: `no local lane; ${sel.remote.length} requires-remote obligation(s)${tierNote}` };
  // Runnable groups run even when other files are unclaimed: a real failure is reported as one, and an all-green run is still incomplete.
  const plan = planRuns(ctx, sel.localTests);
  if (plan.isolationError) return { ...base, status: 'incomplete', code: plan.isolationError.code, detail: plan.isolationError.detail, fix: plan.isolationError.fix };
  const gap = plan.unclaimed.length ? planGap(ctx, plan, sel.localTests.length) : null;
  const unsupported = plan.dropped?.length ? [...new Set(plan.dropped)].sort() : undefined;
  const withUnsupported = unsupported ? { unsupported } : {};
  const dropped = unsupported ? `${unsupported.length} selected file(s) the declared runner cannot run (not run, not counted as covered): ${unsupported.join(' ')}` : '';
  if (!plan.groups.length && dropped) return { ...base, ...withUnsupported, unsupportedOnly: true, status: sel.remote.length ? 'requires-remote' : 'pass', lines: [...lines, `not run: ${dropped}`], detail: `no selected file is one the declared runner can run; ${dropped}${tierNote}` };
  if (!plan.groups.length) return { ...base, status: 'incomplete', ...gap, ...(gap?.environment ? { lines: [...lines, environmentLine(gap.environment)] } : {}) };
  const { groups } = plan;
  const total = groups.reduce((n, g) => n + g.files.length, 0);
  const runtime = launchRuntime(ctx.repoRoot, ctx.env, { isolation: ctx.isolation });
  if (runtime.refusal) return { ...base, ...withUnsupported, ...runtime.refusal, cause: 'environment', environment: launchCause('runtime', runtime.refusal.detail), lines: [`runtime: ${runtime.label}`, environmentLine(launchCause('runtime', runtime.refusal.detail))] };
  const r = await runLocal(ctx, runtime.env, groups);
  const countedFailure = hasCountedFailure(r);
  const adapters = [...new Set(groups.map(g => adapterFor(g.runner)).filter(Boolean))];
  const skipNotes = r.executed !== 0 ? r.skippedParts.map(p => `skipped-only run (${p.skipped} skipped, 0 executed): ${p.files.slice(0, 8).join(' ')}${p.files.length > 8 ? ' …' : ''}`) : [];
  const runLines = [...lines, ...(dropped ? [`not run: ${dropped}`] : []), ...skipNotes, `runtime: ${runtime.label}`, `progress: ${adapters.join(', ') || 'none (no progress adapter for this runner; serial files and heartbeats only)'}`, `ran: ${r.command.length > 200 ? `${r.command.slice(0, 200)}…` : r.command}`, `log: ${r.log}`, ...r.tail.map(l => `  ${l}`)];
  const withRun: CheckResult = { ...base, ...withUnsupported, log: r.log, ...(r.exit !== 0 || countedFailure || r.executed === 0 ? { logRange: r.range } : {}), lines: runLines, inputs: { ...inputs, command: sha256(r.command), runtime: runtime.label } };
  if (r.exit === null) {
    const why = unfinished(ctx, r, total);
    return why.environment ? environmentResult(withRun, why.environment, why.detail!) : { ...withRun, status: 'incomplete', ...why };
  }
  if (r.exit !== 0) {
    // The runner's own summary decides: a counted failure is the diff's. Only a run that reported no test at all, and whose runner was not seen
    // starting a test file (a test that exits the process before the summary cannot relabel itself), is read from its raw output; exit 127 counts
    // only when the runner's binary is off PATH.
    const rawTail = r.bad ? readRange(r.log, r.bad.start, r.bad.end).trim().split('\n').slice(-25).join('\n') : '';
    const badCwd = r.bad?.cwd ? path.resolve(ctx.repoRoot, r.bad.cwd) : ctx.repoRoot;
    const environment = r.executed === null && !countedFailure && r.bad && !r.bad.observedStart ? classifyCommandEnvironment(r.bad.runner, rawTail, r.exit, ctx.isolation?.enabled ? isolatedProbeEnv(runtime.env) : runtime.env, ctx.isolation?.enabled ? { hasBinary: b => isIsolatedBinaryAvailable(b, runtime.env, badCwd) } : undefined) : null;
    if (environment) return environmentResult(withRun, environment, `the runner exited ${r.exit} before any test was counted (${total} files): ${environment.evidence}`);
    // Playwright counts a test whose browser is not installed as failed; when every test of every failed run failed and Playwright says so, the machine lacks the browsers.
    const failedRuns = r.runs.filter(x => x.exit !== 0);
    if (failedRuns.every(x => x.noBrowsers && x.failed !== null && x.failed === x.executed)) return environmentResult(withRun, { kind: 'missing-binary', evidence: `Playwright browsers not installed (npx playwright install): ${failedRuns[0]!.noBrowsers}`, proof: 'output' }, `every Playwright test failed to launch its browser (${r.failed} of ${r.executed}; ${total} files)`);
    return { ...withRun, status: 'fail', cause: 'diff', code: 'PREGATE_LANE_FAILED', detail: `local lane exited ${r.exit} (${r.failed ?? '?'} failed of ${r.executed ?? '?'} ran; ${total} files; pipefail)`, fix: `read ${r.log}, fix the in-branch failure, rerun gstack-pregate --stage tests` };
  }
  if (countedFailure) {
    const failedRuns = r.runs.filter(hasCountedFailure);
    if (failedRuns.every(x => x.noBrowsers && x.failed !== null && x.failed === x.executed)) return environmentResult(withRun, { kind: 'missing-binary', evidence: `Playwright browsers not installed (npx playwright install): ${failedRuns[0]!.noBrowsers}`, proof: 'output' }, `every Playwright test failed to launch its browser (${r.failed} of ${r.executed}; ${total} files)`);
    return { ...withRun, status: 'fail', cause: 'diff', code: 'PREGATE_LANE_FAILED', detail: `local lane reported ${r.failed} failed of ${r.executed ?? '?'} ran (runner exited 0; ${total} files; pipefail)`, fix: `read ${r.log}, fix the in-branch failure, rerun gstack-pregate --stage tests` };
  }
  if (r.executed === 0) return { ...withRun, status: 'fail', cause: 'diff', code: 'PREGATE_LANE_FAILED', detail: `ZERO-RUN: the runner reported 0 tests${r.zero ? ` in ${r.zero}` : ''} (${total} selected file(s)${r.zeroSkipped ? `; ${r.zeroSkipped} skipped, 0 executed` : ''})`, fix: 'a bad selector, a missing file or a skipped describe; exit 0 is not a pass' };
  const detail = `${r.executed ?? 'count unavailable'} tests ran in ${total} file(s)${r.serial ? ` (${r.serial} serial)` : ''}, exit 0${r.skipped ? `; ${r.skipped} skipped` : ''}${dropped ? `; ${dropped}` : ''}${sel.remote.length ? `; ${sel.remote.length} requires-remote obligation(s)` : ''}${tierNote}`;
  if (gap) return { ...withRun, status: 'incomplete', ...gap, detail: `${detail}; ${gap.detail}`, ...(gap.environment ? { lines: [...runLines, environmentLine(gap.environment)] } : {}) };
  return { ...withRun, status: sel.remote.length ? 'requires-remote' : 'pass', detail };
}

/**
 * With no policy anywhere (no base `.gstack/pregate.json`, no user-owned
 * file), an unmapped file is a warning with a starter policy, not a hard
 * failure: the selected tests still ran and their verdict stands; a green run
 * becomes `warn` (PREGATE_NO_POLICY) so the first /ship in a new repo is not
 * blocked before the owner has written a lane policy.
 */
function withStarter(ctx: PregateContext, sel: Selection, result: CheckResult): CheckResult {
  const lines = [...(result.lines ?? []), ...starterPolicy(ctx, sel.noLane, detectRunner(ctx, sel.localTests.length ? sel.localTests : sel.tests))];
  const noted = `${sel.noLane.length} touched file(s) with no test lane under ${ctx.configKind === 'none' ? 'no policy' : 'a policy that declares no lanes'} (starter printed)`;
  if (result.status !== 'pass') return { ...result, lines, detail: `${result.detail}; ${noted}`, ...(result.status === 'requires-remote' && !result.code ? { code: 'PREGATE_NO_POLICY' } : {}) };
  const fix = ctx.configKind === 'none'
    ? `review the starter above, write it with gstack-pregate init, edit each TODO, then commit ${PREGATE_CONFIG_PATH} on the base branch; from then on an unmapped file is PREGATE_NO_LANE`
    : `review the starter above and add its dependencies to ${ctx.configFile}${ctx.configKind === 'user' ? '' : ' on the base branch'}, editing each TODO; from then on an unmapped file is PREGATE_NO_LANE`;
  return { ...result, status: 'warn', code: 'PREGATE_NO_POLICY', lines, detail: `${result.detail}; ${noted}`, fix };
}

/**
 * `warn: ["lanes"]` under a policy that declares lanes: the selected tests ran
 * and their verdict stands (a red lane is still `fail`, an unfinished one
 * `incomplete`); only a green run becomes `warn` PREGATE_NO_LANE naming the
 * files with no lane. Before GST-775 the downgraded failure returned before
 * any test ran, so a red test beside an unmapped file passed.
 */
function withNoLaneWarning(ctx: PregateContext, sel: Selection, result: CheckResult): CheckResult {
  const noted = `${sel.noLane.length} touched file(s) with no test lane: ${sel.noLane.join(' ')} (downgraded to warn by ${ctx.configLabel})`;
  if (result.status !== 'pass') return { ...result, detail: `${result.detail}; ${noted}`, ...(result.status === 'requires-remote' && !result.code ? { code: 'PREGATE_NO_LANE' } : {}) };
  return { ...result, status: 'warn', code: 'PREGATE_NO_LANE', detail: `${result.detail}; ${noted}`, fix: noLaneFix(ctx, sel.noLane) };
}

async function run(ctx: PregateContext): Promise<CheckResult> {
  let sel: Selection;
  try { sel = selectLanes(ctx); }
  catch (e) {
    if (e instanceof IsolationAbortError) return { id: 'lanes', stage: 'tests', status: 'incomplete', inputs: baseInputs(ctx), code: e.code, detail: e.detail, fix: e.fix };
    throw e;
  }
  for (const line of sel.provenance) ctx.explain.push(line);
  for (const [lane, set] of Object.entries(sel.laneSets)) ctx.explain.push(`lane ${lane}: ${set === '?' ? 'file set unknown' : `${set.length} files`}`);
  const inputs = baseInputs(ctx, { selection: sha256(sel.tests.join('\n')), localTests: sha256(sel.localTests.join('\n')), remote: sha256(sel.remote.map(r => `${r.lane}:${r.tests.join(',')}`).join('\n')) });
  const declared = ctx.configKind !== 'none' && ctx.policyDeclaresLanes !== false;
  const mode: NoLaneMode = !declared ? 'no-policy' : ctx.config.warn.includes('lanes') ? 'warned' : 'strict';
  const deferred = sel.declaredTier.map(d => d.glob);
  const deferredOnly = sel.localTests.length === 0 && (deferred.length > 0 || sel.remote.length > 0);
  const base: CheckResult = { id: 'lanes', stage: 'tests', status: 'pass', inputs, lines: describe(ctx, sel, mode), remote: sel.remote, ...(deferred.length ? { deferred } : {}), ...(deferredOnly ? { deferredOnly: true } : {}) };
  const docs = docsOnlyLane(ctx, base);
  if (docs) return docs;
  const lost = new Set(sel.removed.flatMap(r => r.lostCoverage)).size;
  const removedNote = sel.removed.length ? `${sel.removed.length} removed path(s)${lost ? `; ${lost} subject(s) lost their last test` : ''}` : '';
  const withRemoved = (r: CheckResult): CheckResult => (removedNote ? { ...r, detail: r.detail ? `${r.detail}; ${removedNote}` : removedNote } : r);
  if (sel.noLane.length && mode === 'strict') {
    return withRemoved({ ...base, status: 'fail', cause: 'diff', code: 'PREGATE_NO_LANE', detail: `${sel.noLane.length} touched file(s) with no test lane: ${sel.noLane.join(' ')}`, fix: noLaneFix(ctx, sel.noLane) });
  }
  const reuse = ctx.fromRun ? fromRun(ctx, sel) : null;
  if (reuse) ctx.progress(reuse.line);
  const rest = reuse?.passed.length ? { ...sel, localTests: sel.localTests.filter(t => !reuse.passed.includes(t)), gateTests: sel.gateTests.filter(t => !reuse.passed.includes(t)) } : sel;
  const ran = await runSelected(ctx, rest, base);
  const adjusted = reuse?.passed.length && ran.unsupportedOnly ? (() => { const { unsupportedOnly: _u, ...restRan } = ran; return restRan; })() : ran;
  const reused = !reuse ? adjusted : { ...adjusted, lines: [reuse.line, ...(adjusted.lines ?? [])], ...(reuse.receipt ? { from_run: { receipt: reuse.receipt, files: reuse.passed }, detail: `${reuse.passed.length} of ${sel.localTests.length} local test file(s) passed in the --from-run run; ${adjusted.detail ?? adjusted.status}` } : {}) };
  const result = withRemoved(reused);
  if (!sel.noLane.length) return result;
  return mode === 'no-policy' ? withStarter(ctx, sel, result) : withNoLaneWarning(ctx, sel, result);
}

/** The base profiles a run may verify under here: this machine's OS, and a workflow that holds a lane this machine runs. */
export function fromRunProfiles(ctx: PregateContext, profiles: Record<string, RunProfile>): string[] {
  const os = ({ linux: 'Linux', darwin: 'macOS', win32: 'Windows' } as Record<string, string>)[ctx.platform];
  return Object.entries(profiles).filter(([, p]) => p.os === os && ctx.lanes.some(l => l.tier !== 'platform' && l.id.startsWith(`${p.workflow}/`))).map(([n]) => n);
}

/**
 * `--from-run`: verify the run against the base branch's profiles for this machine's OS whose workflow holds a lane this
 * machine runs (not a platform lane), on exactly this tree; the selected local test files its tree.json lists are the
 * ones it already passed. Profiles are matched by workflow and OS, never by name, so none has to be named after a lane.
 */
function fromRun(ctx: PregateContext, sel: Selection): { line: string; passed: string[]; receipt?: string } {
  const { ref, check, runs } = ctx.fromRun!;
  if ('error' in check) return { line: `REUSE: refused reason=profiles_unavailable — ${check.error}; every selected test runs here`, passed: [] };
  const names = fromRunProfiles(ctx, check.profiles);
  const verdicts = (runs ?? [{ ref, profile: null }]).map(r => verifyFromRun(check, r.ref, r.profile ? names.filter(n => n === r.profile) : names, ctx.wtree, ctx.head));
  const ok = verdicts.flatMap(v => (v.ok ? [v.evidence] : []));
  const v = verdicts[0]!;
  if (!ok.length && !v.ok) return { line: `REUSE: refused reason=${v.reason} — ${v.detail}; every selected test runs here`, passed: [] };
  let changed: string | null = null;
  try { for (const e of ok.length > 1 ? ok : []) changed ??= runChanged(check.deps, e.run_id, e.run_attempt); }
  catch (err) { changed = `reading the runs again failed: ${String((err as Error)?.message ?? err).slice(0, 200)}`; }
  if (changed) return { line: `REUSE: refused reason=run_changed — ${changed}; every selected test runs here`, passed: [] };
  const ran = new Set(ok.flatMap(ranFiles));
  const passed = sel.localTests.filter(t => ran.has(t));
  const skipped = sel.localTests.filter(t => !ran.has(t) && ok.some(e => e.skipped?.includes(t))).length;
  const receipt = `run tree=${ctx.wtree.slice(0, 12)} tests=${ok.reduce((n, e) => n + (e.tests ?? e.files.length), 0)} ${runReceiptFields(ok, check.now)}`;
  return { line: `REUSE: accepted ${passed.length} of ${sel.localTests.length} selected local test file(s) from ${receipt}; ${sel.localTests.length - passed.length} still run${skipped ? ` (${skipped} skipped every test in the run)` : ''}`, passed, receipt };
}

/**
 * The fix line for PREGATE_NO_LANE. When the branch edits `.gstack/pregate.json`
 * while the policy comes from elsewhere (the base copy, or the user-owned file),
 * a lane the branch adds does not count yet, and saying "declare its lane" again
 * sends the author round in a circle. That is the trust boundary working (a
 * branch cannot loosen its own gate), so the line says so and names the two
 * routes; it never switches to the head policy on its own.
 */
function noLaneFix(ctx: PregateContext, noLane: readonly string[]): string {
  const device = noLane.some(isDeviceDart) ? `; pregate does not run device tests, so declare "**/integration_test/**": [] (and "**/test_driver/**": []) on ${ctx.base} and let CI run them` : '';
  const fix = `add a test that names the file, or declare its lane (or []) under dependencies — or empty_lanes for other documentation — in ${ctx.configFile}${device}`;
  if (ctx.configKind === 'head' || !ctx.touched.some(t => t.path === PREGATE_CONFIG_PATH && t.status !== 'D')) return fix;
  return `this branch edits ${PREGATE_CONFIG_PATH}, but the policy comes from ${ctx.configLabel} so a branch cannot loosen its own gate, and a lane it adds counts only once it is on ${ctx.base}: land the policy change in its own PR first, or rerun with --policy-from head --allow-repo-commands (gstack-ship-preflight forwards it; a head policy may only add test lanes, and a [] declaration must land on ${ctx.base} first), which records the run as policy head (unreviewed); otherwise ${fix}`;
}

export const lanesCheck: CheckDef = { id: 'lanes', stage: 'tests', tier: 1, downgradable: true, needsRepoCommands: true, run };
