/**
 * gstack-checks: the inner build-and-verify loop behind /build-check (GST-116).
 *
 * detect: the repo's non-test checks (a CLAUDE.md gstack:verify: line, else a
 * Health Stack section in CLAUDE.md/AGENTS.md/GEMINI.md, else manifests). Read-only.
 * run: those checks plus the tests pregate's own selector picks, run locally
 * under pregate's supervision. Tests come from lib/pregate only: there is no
 * second selector, so a /build-check selection is the pregate selection. It never
 * writes .gstack/tmp/pregate.json or clears an obligation.
 * Consent: run executes nothing until the exact command set (checks, the pregate
 * runner and every selection manifest command) is trusted for this repo, or the
 * caller passes --allow-repo-commands.
 * status: reads the last run's ledger; READY_FOR_SHIP only when every check
 * passed at the current tree and command set. It runs nothing.
 * quick: the pass `/build-check quick` runs, for example right before a commit
 * (GST-3150). Same checks and selection as run, but it never asks for consent:
 * an untrusted command set or a missing policy source ends it with one `VERIFY skipped: <reason>` line, and a not-run result
 * (ENV, UNMAPPED, TOO_BROAD) is named, never a red. A TIMEOUT is a red: a check
 * that never finished proved nothing. The checks share one deadline, and the
 * test stage starts with what is left (its runner can still run past it).
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { slugFromEnvironment } from './bin-context';
import { spawnSync } from './spawn-sync';
import { resolveStateRoot } from './state-root';
import { gbrainConfigDir } from './gbrain-exec';
import { wtreeFingerprint } from './script-invocation';
import { DEFAULT_CONFIG, PREGATE_CONFIG_PATH, type PregateConfig } from './pregate/config';
import { DEFAULT_STALL_TIMEOUT_S, buildContext, defaultScratchRoot, defaultUserConfigPath, describeRefusal, touchedFiles, withFingerprint, wtreeRefusal, type ContextRefusal } from './pregate/context';
import { createScratch, scratchRunId } from './pregate/run-scratch';
import { selectLanes } from './pregate/lane-selection';
import { isUnmanagedJsPackage, lanesCheck, readPackageJson } from './pregate/checks/lanes';
import { classifyCommandEnvironment } from './pregate/environment';
import { boundFailureLines, readFailureExcerpt, readRange, supervise } from './pregate/supervise';
import type { CheckResult, PregateContext } from './pregate/types';
import { defaultBaseBranch, isOfflineEnv, noDefaultBaseLine } from './default-base';
import {
  findMakefile,
  formatLocalRunner,
  invokesMake,
  isMakefileSource,
  makefileDigests,
  makefileTargets,
  mergeTestOutcomes,
  planLocalFallbackTests,
  runLocalFallbackTests,
  type LocalFallback,
  type LocalTestRunner,
} from './checks-fallback';
export { isOfflineEnv } from './default-base';
export { formatLocalRunner, makefileTargets, type LocalFallback, type LocalTestRunner, type LocalTestStep } from './checks-fallback';

/** body: the package.json script behind a '<pm> run x' command, shown by detect; trust hashes the whole scripts map. */
export interface Check { name: string; command: string; source: string; body?: string }
export type Verdict = 'PASS' | 'DEFERRED' | 'FAIL' | 'ZERO_RUN' | 'UNMAPPED' | 'TOO_BROAD' | 'ENV' | 'TIMEOUT' | 'INCOMPLETE';
export interface Outcome { name: string; verdict: Verdict; ms: number; detail: string; lines: string[]; log?: string; notCovered?: string[]; unsupported?: string[] }
/** basis: the base commit and policy the selection was made against, so a moved base or changed policy is not READY. */
export interface Ledger { tree: string; set: string; basis: string; at: string; results: Array<Pick<Outcome, 'name' | 'verdict'>>; notCovered: string[]; unsupported?: string[] }

export const TESTS = 'tests';
export const MAX_LOCAL_TESTS = 300;
export const MAX_FAIL_LINES = 40;
export const QUICK_RED_LINES = 10;

const read = (file: string): string | null => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** The gstack:verify: declaration, parsed as bin/gstack-verify-gate's sed does (first line, -->, backticks and trailing space dropped). */
export function declaredVerify(claudeMd: string): string | null {
  for (const line of claudeMd.split(/\r?\n/)) {
    const m = /^[ \t\r\f\v]*(?:<!--[ \t\r\f\v]*)?gstack:verify:[ \t\r\f\v]*(.*)$/.exec(line);
    if (!m) continue;
    const cmd = m[1].split('-->')[0].replace(/`/g, '').replace(/\s+$/, '');
    return cmd || null;
  }
  return null;
}

/** Host instruction files searched for '## Health Stack', in precedence order (CLAUDE.md > AGENTS.md > GEMINI.md). */
export const HEALTH_STACK_FILES = ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md'] as const;
const HEALTH_STACK_HEADING = /^##\s+Health Stack\s*$/;

/** First host instruction file containing a '## Health Stack' heading, in precedence order. */
export function findHealthStackFile(root: string): { file: string; text: string } | null {
  for (const file of HEALTH_STACK_FILES) {
    const text = read(path.join(root, file));
    if (text !== null && text.split(/\r?\n/).some(l => HEALTH_STACK_HEADING.test(l))) return { file, text };
  }
  return null;
}

/** The '## Health Stack' section (/health's own format): '- key: command' rows. 'test' and 'tests' are left to pregate unless keepTests (/health scores them); a repeated key gets -2, -3 so every check has its own name. */
export function healthStack(claudeMd: string, keepTests = false, source = 'CLAUDE.md Health Stack'): Check[] {
  const lines = claudeMd.split(/\r?\n/);
  const start = lines.findIndex(l => HEALTH_STACK_HEADING.test(l));
  if (start < 0) return [];
  const checks: Check[] = [];
  const seen = new Map<string, number>();
  const taken = new Set<string>();
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line)) break;
    const m = /^\s*[-*]\s*([A-Za-z0-9_-]+):\s*(.+?)\s*$/.exec(line);
    if (!m || (!keepTests && ['test', TESTS].includes(m[1].toLowerCase()))) continue;
    const key = m[1].toLowerCase();
    let n = seen.get(key) ?? 0;
    let name = key;
    while (taken.has(name)) name = `${key}-${++n + 1}`;
    seen.set(key, n);
    taken.add(name);
    checks.push({ name, command: m[2].replace(/`/g, ''), source });
  }
  return checks;
}

function packageManager(root: string): { run: string; exec: string } {
  if (fs.existsSync(path.join(root, 'bun.lock')) || fs.existsSync(path.join(root, 'bun.lockb'))) return { run: 'bun run', exec: 'bunx' };
  if (fs.existsSync(path.join(root, 'pnpm-lock.yaml'))) return { run: 'pnpm run', exec: 'pnpm exec' };
  if (fs.existsSync(path.join(root, 'yarn.lock'))) return { run: 'yarn run', exec: 'yarn' };
  return { run: 'npm run', exec: 'npx' };
}

/** Checks the manifests declare. Never invents a command: a tool is used only when the project declares it. */
export function manifestChecks(root: string): Check[] {
  const checks: Check[] = [];
  const pkgText = read(path.join(root, 'package.json'));
  if (pkgText) {
    let pkg: { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> } = {};
    try { pkg = JSON.parse(pkgText); } catch { /* an unreadable package.json declares nothing */ }
    const scripts = pkg.scripts ?? {};
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const pm = packageManager(root);
    if (scripts.typecheck) checks.push({ name: 'typecheck', command: `${pm.run} typecheck`, source: 'package.json', body: scripts.typecheck });
    else if (deps.typescript && fs.existsSync(path.join(root, 'tsconfig.json'))) checks.push({ name: 'typecheck', command: `${pm.exec} tsc --noEmit`, source: 'tsconfig.json' });
    if (scripts.lint) checks.push({ name: 'lint', command: `${pm.run} lint`, source: 'package.json', body: scripts.lint });
    else if (deps['@biomejs/biome'] && ['biome.json', 'biome.jsonc'].some(f => fs.existsSync(path.join(root, f)))) checks.push({ name: 'lint', command: `${pm.exec} biome check .`, source: 'biome.json' });
    else if (deps.eslint && fs.readdirSync(root).some(f => /^(eslint\.config\.[cm]?[jt]s|\.eslintrc(\..+)?)$/.test(f))) checks.push({ name: 'lint', command: `${pm.exec} eslint .`, source: 'eslint config' });
    if (scripts.build) checks.push({ name: 'build', command: `${pm.run} build`, source: 'package.json', body: scripts.build });
  }
  const pyproject = read(path.join(root, 'pyproject.toml'));
  if (pyproject) {
    if (/\bruff\b/.test(pyproject)) checks.push({ name: 'lint', command: 'ruff check .', source: 'pyproject.toml' });
    if (/\bmypy\b/.test(pyproject)) checks.push({ name: 'typecheck', command: 'mypy .', source: 'pyproject.toml' });
  }
  const cargo = read(path.join(root, 'Cargo.toml'));
  if (cargo !== null) checks.push({ name: 'build', command: 'cargo check --all-targets', source: 'Cargo.toml' });
  if (cargo !== null && (/^\[(workspace\.)?lints\.clippy\]/m.test(cargo) || ['clippy.toml', '.clippy.toml'].some(f => fs.existsSync(path.join(root, f))))) checks.push({ name: 'lint', command: 'cargo clippy --all-targets', source: 'Cargo.toml' });
  if (fs.existsSync(path.join(root, 'go.mod'))) checks.push({ name: 'vet', command: 'go vet ./...', source: 'go.mod' }, { name: 'build', command: `go build -o ${process.platform === 'win32' ? 'NUL' : '/dev/null'} ./...`, source: 'go.mod' });
  const mk = findMakefile(root);
  if (mk !== null) {
    const targets = makefileTargets(mk.text);
    if (targets.has('typecheck')) checks.push({ name: 'typecheck', command: `make -f ${mk.name} typecheck`, source: mk.name });
    if (targets.has('lint')) checks.push({ name: 'lint', command: `make -f ${mk.name} lint`, source: mk.name });
    if (targets.has('build')) checks.push({ name: 'build', command: `make -f ${mk.name} build`, source: mk.name });
  }
  const seen = new Set<string>();
  return checks.filter(c => (seen.has(c.name) ? false : (seen.add(c.name), true)));
}

/** Local test runner declared in a Health Stack section (CLAUDE.md > AGENTS.md > GEMINI.md) or repository manifests, without inventing commands. */
export function detectLocalTestRunner(root: string): LocalTestRunner | null {
  const claude = read(path.join(root, 'CLAUDE.md')) ?? '';
  let scripts: Record<string, string> = {};
  const pkgText = read(path.join(root, 'package.json'));
  if (pkgText) {
    try { scripts = JSON.parse(pkgText).scripts ?? {}; } catch { /* unreadable package.json declares nothing */ }
  }
  const withBody = (runner: LocalTestRunner): LocalTestRunner => {
    if (runner.body !== undefined) return runner;
    const script = /^(?:npm|pnpm|yarn|bun)\s+run\s+([\w:.-]+)/.exec(runner.command)?.[1];
    return script && typeof scripts[script] === 'string' ? { ...runner, body: scripts[script] } : runner;
  };
  if (!declaredVerify(claude)) {
    const found = findHealthStackFile(root);
    const stackTests = found ? healthStack(found.text, true, `${found.file} Health Stack`).filter(c => /^(?:test|tests)(?:-\d+)?$/.test(c.name)) : [];
    if (stackTests.length === 1) return withBody({ command: stackTests[0]!.command, source: stackTests[0]!.source, kind: 'manifest-script' });
    if (stackTests.length > 1) {
      const steps = stackTests.map(c => withBody({ command: c.command, source: c.source, kind: 'manifest-script' }));
      return {
        command: steps.map(s => s.command).join(' && '),
        source: steps[0]!.source,
        kind: 'manifest-script',
        steps: steps.map(s => ({ command: s.command, ...(s.body !== undefined ? { body: s.body } : {}) })),
      };
    }
  }
  const testScript = scripts.test;
  if (typeof testScript === 'string' && testScript.trim() && !/[\r\n]/.test(testScript) && !/no test specified/i.test(testScript)) {
    return { command: `${packageManager(root).run} test`, source: 'package.json', body: testScript, kind: 'manifest-script' };
  }
  const pyproject = read(path.join(root, 'pyproject.toml'));
  if (pyproject && /\bpytest\b/.test(pyproject)) return { command: 'python3 -m pytest', source: 'pyproject.toml', kind: 'ecosystem-default' };
  if (read(path.join(root, 'Cargo.toml')) !== null) return { command: 'cargo test', source: 'Cargo.toml', kind: 'ecosystem-default' };
  if (fs.existsSync(path.join(root, 'go.mod'))) return { command: 'go test ./...', source: 'go.mod', kind: 'ecosystem-default' };
  const mk = findMakefile(root);
  if (mk !== null) {
    const targets = makefileTargets(mk.text);
    if (targets.has('test')) return { command: `make -f ${mk.name} test`, source: mk.name, kind: 'manifest-script' };
    if (targets.has('check')) return { command: `make -f ${mk.name} check`, source: mk.name, kind: 'manifest-script' };
  }
  return null;
}

/** The non-test checks, in order of authority: a gstack:verify: declaration, a Health Stack section (CLAUDE.md > AGENTS.md > GEMINI.md), the manifests. */
export function detectChecks(root: string): Check[] {
  const declared = declaredVerify(read(path.join(root, 'CLAUDE.md')) ?? '');
  const found = declared ? null : findHealthStackFile(root);
  const stack = found ? healthStack(found.text, false, `${found.file} Health Stack`) : [];
  const checks = declared ? [{ name: 'verify', command: declared, source: 'CLAUDE.md gstack:verify:' }] : stack.length ? stack : manifestChecks(root);
  let scripts: Record<string, string> = {};
  try { scripts = JSON.parse(read(path.join(root, 'package.json')) ?? '{}').scripts ?? {}; } catch { /* no scripts */ }
  return checks.map(c => {
    const script = /^(?:npm|pnpm|yarn|bun)\s+run\s+([\w:.-]+)/.exec(c.command)?.[1];
    return c.body === undefined && script && scripts[script] ? { ...c, body: scripts[script] } : c;
  });
}

export const HEALTH_DIMENSIONS = ['typecheck', 'lint', 'test', 'deadcode', 'shell', 'gbrain'] as const;
export interface HealthDimensions { checks: Array<{ dimension: string; command: string; source: string }>; missing: Array<{ dimension: string; reason: string }> }

/**
 * /health Step 1, in the directory /health runs from: a Health Stack section (CLAUDE.md > AGENTS.md > GEMINI.md) row for row (test rows kept; a section with no
 * rows still turns auto-detection off), else /health's own presence rules,
 * which may use a tool found on PATH (unlike /build-check's declared-only manifestChecks). Reads files and PATH; runs nothing.
 * test/health-detect-no-loss.test.ts holds these rules to the shell block they replaced.
 */
export function healthDimensions(root: string, env: NodeJS.ProcessEnv = process.env): HealthDimensions {
  const stackFile = findHealthStackFile(root);
  if (stackFile) {
    const stack = healthStack(stackFile.text, true, `${stackFile.file} Health Stack`);
    const keys = new Set(stack.map(c => c.name.replace(/-\d+$/, '').replace(/^tests$/, 'test')));
    return { checks: stack.map(c => ({ dimension: c.name, command: c.command, source: c.source })), missing: HEALTH_DIMENSIONS.filter(d => !keys.has(d)).map(dimension => ({ dimension, reason: stack.length ? `not in the ${stackFile.file} Health Stack section` : `the ${stackFile.file} Health Stack section has no "- key: command" rows` })) };
  }
  const has = (file: string) => fs.existsSync(path.join(root, file));
  const which = (bin: string) => Bun.which(bin, { PATH: env.PATH ?? '' }) !== null;
  const pkgText = read(path.join(root, 'package.json'));
  const pyproject = read(path.join(root, 'pyproject.toml'));
  let testScript: unknown;
  try { testScript = pkgText?.includes('"test"') ? JSON.parse(pkgText).scripts?.test : undefined; } catch { /* an unreadable package.json declares nothing */ }
  const listDir = (dir: string) => { try { return fs.readdirSync(dir); } catch { return []; } };
  const shellFiles = ['.', 'scripts', 'bin'].some(dir => listDir(path.join(root, dir)).some(f => f.endsWith('.sh')));
  const gbrainDir = gbrainConfigDir(env);
  const gbrainConfigLabel = env.GBRAIN_HOME?.trim() ? '$GBRAIN_HOME/.gbrain/config.json' : '~/.gbrain/config.json';
  const found: Array<[string, string, string] | false> = [
    has('tsconfig.json') && ['typecheck', 'tsc --noEmit', 'tsconfig.json'],
    (has('biome.json') || has('biome.jsonc')) && ['lint', 'biome check .', 'biome.json'],
    listDir(root).some(f => /^(eslint\.config\..+|\.eslintrc(\..+)?)$/.test(f)) && ['lint', 'eslint .', 'eslint config'],
    !!pyproject && /pylint|ruff/.test(pyproject) && ['lint', 'ruff check .', 'pyproject.toml'],
    typeof testScript === 'string' && testScript !== '' && !/[\r\n]/.test(testScript) && ['test', testScript, 'package.json'],
    !!pyproject && pyproject.includes('pytest') && ['test', 'pytest', 'pyproject.toml'],
    has('Cargo.toml') && ['test', 'cargo test', 'Cargo.toml'],
    has('go.mod') && ['test', 'go test ./...', 'go.mod'],
    which('knip') && ['deadcode', 'knip', 'PATH'],
    !!pkgText?.includes('"knip"') && ['deadcode', 'npx knip', 'package.json'],
    which('shellcheck') && shellFiles && ['shell', 'shellcheck', 'PATH, *.sh in the root, scripts/ or bin/'],
    which('gbrain') && !!env.HOME && !!gbrainDir && fs.existsSync(path.join(gbrainDir, 'config.json')) && ['gbrain', 'timeout 5s gbrain doctor --json', `PATH, ${gbrainConfigLabel}`],
  ];
  const checks = found.filter((c): c is [string, string, string] => !!c).map(([dimension, command, source]) => ({ dimension, command, source }));
  const reasons: Record<string, string> = {
    typecheck: 'no tsconfig.json',
    lint: 'no biome.json, eslint config, or pyproject.toml naming ruff or pylint',
    test: typeof testScript === 'string' && /[\r\n]/.test(testScript) ? 'the package.json test script spans lines; list it in a CLAUDE.md Health Stack section' : 'no package.json test script, pytest in pyproject.toml, Cargo.toml or go.mod',
    deadcode: 'knip is not on PATH or in package.json',
    shell: which('shellcheck') ? 'no *.sh file in the root, scripts/ or bin/' : 'shellcheck is not on PATH',
    gbrain: gbrainDir ? `gbrain is not on PATH or ${gbrainConfigLabel} is absent` : 'GBRAIN_HOME is relative or has a ".." segment, which gbrain refuses',
  };
  return { checks, missing: HEALTH_DIMENSIONS.filter(d => !checks.some(c => c.dimension === d)).map(dimension => ({ dimension, reason: reasons[dimension] })) };
}

/** Every command a run could execute, read without executing any: the checks, the pregate runner and each selection manifest command. */
export function commandSet(root: string, checks: readonly Check[], config: Pick<PregateConfig, 'runner' | 'selection'>, localTestRunner?: LocalTestRunner | null, extraRunners?: readonly string[]): string {
  const usesMakefile = checks.some(c => isMakefileSource(c.source) || invokesMake(c.body ?? c.command))
    || isMakefileSource(localTestRunner?.source)
    || invokesMake(localTestRunner?.body ?? localTestRunner?.command)
    || (localTestRunner?.steps?.some(s => invokesMake(s.body ?? s.command)) ?? false);
  return sha256(JSON.stringify({
    checks: checks.map(c => [c.name, c.command, c.body ?? '']),
    scripts: packageScripts(root),
    runner: config.runner ?? detectedRunnerInputs(root),
    selection: Object.entries(config.selection ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    ...(localTestRunner ? { localTestRunner: [localTestRunner.command, localTestRunner.body ?? '', localTestRunner.source, ...(localTestRunner.steps?.map(s => [s.command, s.body ?? '']) ?? [])] } : {}),
    ...(extraRunners?.length ? { extraRunners: [...extraRunners].sort() } : {}),
    ...(usesMakefile ? { makefiles: makefileDigests(root) } : {}),
  }));
}

/** Every package.json script: a check or script can call any of them (npm run a && npm run b, yarn a, nested runs), so trust covers the whole map. */
function packageScripts(root: string): Array<[string, string]> {
  try {
    const parsed = JSON.parse(read(path.join(root, 'package.json')) ?? '{}');
    const scripts = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.scripts && typeof parsed.scripts === 'object' && !Array.isArray(parsed.scripts) ? parsed.scripts : {};
    return Object.entries(scripts).map(([k, v]) => [k, JSON.stringify(v)] as [string, string]).sort(([a], [b]) => a.localeCompare(b));
  } catch { return []; }
}

/** With no declared runner pregate picks one from lockfiles, bunfig.toml and test dependencies, so those are what trust covers. */
function detectedRunnerInputs(root: string): string[] {
  const pkg = readPackageJson(root, '');
  const deps = Object.entries({ ...pkg?.dependencies, ...pkg?.devDependencies }).filter(([d, v]) => Boolean(v) && /^(vitest|jest|mocha|ava|@playwright\/test|ember-cli|ember-qunit|ember-mocha)$/.test(d)).map(([d]) => d).sort();
  const markers = ['bun.lock', 'bun.lockb', 'bunfig.toml', 'pnpm-lock.yaml', 'yarn.lock', 'package-lock.json', 'npm-shrinkwrap.json'].filter(f => fs.existsSync(path.join(root, f)));
  return ['detected', ...markers, ...(isUnmanagedJsPackage(pkg) ? ['unmanaged-js'] : []), ...deps];
}

const realRoot = (root: string) => { try { return fs.realpathSync(root); } catch { return path.resolve(root); } };
export function trustStore(env: NodeJS.ProcessEnv = process.env): string { return path.join(resolveStateRoot(env), 'checks-trust'); }

function trustRows(store: string): Array<[string, string]> {
  return (read(store) ?? '').split('\n').filter(Boolean).map(l => l.split('\t') as [string, string]).filter(r => r.length === 2);
}

/** Trust belongs to the repository, so every registered worktree of it shares one row (#4407); any other folder, and rows from before that, are keyed by the checkout folder. */
function trustKeys(root: string): string[] {
  const folder = realRoot(root);
  const env = { ...process.env };
  for (const name of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE']) delete env[name];
  const git = (args: string[]) => spawnSync('git', args, { cwd: root, env, encoding: 'utf8', timeout: 10_000 });
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const dir = common.status === 0 ? common.stdout.trim() : '';
  if (!path.isAbsolute(dir) || dir.includes('\n')) return [folder];
  const list = git(['--git-dir', dir, 'worktree', 'list', '--porcelain']);
  const registered = list.status === 0 && list.stdout.split('\n').some(l => l.startsWith('worktree ') && realRoot(l.slice('worktree '.length)) === folder);
  return registered ? [realRoot(dir), folder] : [folder];
}

export function isTrusted(root: string, set: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const keys = trustKeys(root);
  return trustRows(trustStore(env)).some(([p, h]) => keys.includes(p) && h === set);
}

/** Record root -> command-set hash (0600, atomic, one row per repo) and log the grant beside the verify-gate grants. */
export function recordTrust(root: string, set: string, checks: readonly Check[], config: Pick<PregateConfig, 'runner' | 'selection'>, env: NodeJS.ProcessEnv = process.env, localTestRunner?: LocalTestRunner | null, extraRunners?: readonly string[]): void {
  const store = trustStore(env);
  const keys = trustKeys(root);
  const key = keys[0];
  fs.mkdirSync(path.dirname(store), { recursive: true });
  const rows = trustRows(store).filter(([p]) => !keys.includes(p)).concat([[key, set]]);
  const tmp = `${store}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, rows.map(r => r.join('\t')).join('\n') + '\n', { mode: 0o600 });
  fs.renameSync(tmp, store);
  const sec = path.join(resolveStateRoot(env), 'security');
  fs.mkdirSync(sec, { recursive: true });
  const baseRunner = localTestRunner?.command ?? config.runner ?? 'detected';
  const runnerLabel = extraRunners?.length ? `${baseRunner} + ${extraRunners.join(' | ')}` : baseRunner;
  const grant = { ts: new Date().toISOString(), root: key, set_sha256: set, checks: checks.map(c => c.command), runner: runnerLabel, selection: config.selection ?? {}, tty: !!process.stdin.isTTY };
  fs.appendFileSync(path.join(sec, 'checks-trust-grants.jsonl'), JSON.stringify(grant) + '\n', { mode: 0o600 });
}

export function ledgerPath(root: string, env: NodeJS.ProcessEnv = process.env): string {
  const state = resolveStateRoot(env);
  return path.join(state, 'projects', slugFromEnvironment(state, root, { scope: 'repository' }), 'verify', sha256(realRoot(root)).slice(0, 12), 'last-run.json');
}

export function readLedger(file: string): Ledger | null {
  const text = read(file);
  if (!text) return null;
  try { return JSON.parse(text) as Ledger; } catch { return null; }
}

/** A pregate lanes result as a /build-check verdict. Only a pass (or a pass whose platform/deferred tiers are disclosed) is green; deferred-only runs record DEFERRED, and all-unsupported runs record INCOMPLETE. */
export function testVerdict(r: CheckResult): Pick<Outcome, 'verdict' | 'detail' | 'notCovered' | 'unsupported'> {
  const detail = r.detail ?? '';
  const unsupported = [...new Set(r.unsupported ?? [])].sort();
  const ciNotCovered = [...new Set([
    ...(r.remote ?? []).filter(o => !o.receipt).map(o => o.lane),
    ...(r.deferred ?? []),
  ])].sort();
  const notCovered = [...new Set([...ciNotCovered, ...unsupported])].sort();
  const unsup = unsupported.length ? { unsupported } : {};
  if (r.cause === 'environment' || r.code === 'PREGATE_ENVIRONMENT') return { verdict: 'ENV', detail };
  if (r.code === 'PREGATE_STALLED' || (r.status === 'incomplete' && /timed out|timeout/i.test(detail))) return { verdict: 'TIMEOUT', detail };
  if (/^ZERO-RUN/.test(detail)) return { verdict: 'ZERO_RUN', detail };
  if (r.status !== 'fail' && r.unsupportedOnly && unsupported.length) {
    const hasFiles = unsupported.every(f => detail.includes(f));
    const unsupDetail = hasFiles ? detail : `${detail ? `${detail}; ` : ''}${unsupported.length} selected file(s) the declared runner cannot run (not run, not covered): ${unsupported.join(' ')}`;
    return { verdict: 'INCOMPLETE', detail: unsupDetail, notCovered, unsupported };
  }
  if (r.code === 'PREGATE_NO_LANE' || r.code === 'PREGATE_NO_POLICY') return { verdict: 'UNMAPPED', detail: `${detail} (no test covers a touched file: add one that does)`, ...(notCovered.length ? { notCovered } : {}), ...unsup };
  if (r.status === 'fail') return { verdict: 'FAIL', detail, ...(notCovered.length ? { notCovered } : {}), ...unsup };
  if (r.status === 'pass' || (r.status === 'requires-remote' && !r.code)) {
    if (r.deferredOnly && ciNotCovered.length) {
      const hasTiers = detail.includes('not run here') && ciNotCovered.every(t => detail.includes(t));
      const deferredDetail = hasTiers ? detail : `${detail ? `${detail}; ` : ''}not run here (CI tier: ${ciNotCovered.join(', ')})`;
      return { verdict: 'DEFERRED', detail: deferredDetail, notCovered };
    }
    return { verdict: 'PASS', detail, notCovered, ...unsup };
  }
  return { verdict: 'INCOMPLETE', detail, ...(notCovered.length ? { notCovered } : {}), ...unsup };
}

/** Version of the ledger verdict rules, kept separate from commandSet trust so upgrading verdict semantics invalidates stale ledgers without re-asking command consent. */
export const VERDICT_BASIS_VERSION = 3;
/** deadline (epoch ms) bounds the whole run: each check gets the time left, and one that cannot start before it is a TIMEOUT. */
export interface RunOptions { root: string; only?: string[]; timeoutMs: number; deadline?: number; maxFailLines?: number; env?: NodeJS.ProcessEnv }
export interface Loaded { ctx: PregateContext; checks: Check[]; set: string; localFallback?: LocalFallback }
const basisOf = (ctx: PregateContext) => sha256(JSON.stringify([VERDICT_BASIS_VERSION, ctx.baseRef, ctx.baseSha, ctx.configLabel, ctx.configDigest ?? '']));

function hasOriginRemote(root: string, gitEnv: NodeJS.ProcessEnv): boolean {
  const r = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: root, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 });
  return r.status === 0 && (r.stdout ?? '').trim().length > 0;
}

function offlinePolicyFix(root: string, base: string, message: string, env: NodeJS.ProcessEnv, gitEnv: NodeJS.ProcessEnv): string | undefined {
  const missingRef = message.includes('is not a resolvable commit');
  if (isOfflineEnv(env)) {
    return missingRef
      ? `GSTACK_OFFLINE is set, so remote sync is skipped and origin/${base} is unavailable locally; pass an existing origin/* branch with --base or run the repository's local build and test commands directly (the working-tree copy is never used silently)`
      : `GSTACK_OFFLINE is set, so remote sync is skipped; inspect the pin files committed on origin/${base} or run the repository's local build and test commands directly (the working-tree copy is never used silently)`;
  }
  if (!hasOriginRemote(root, gitEnv)) {
    return missingRef
      ? `no origin remote is configured, so origin/${base} is unavailable; run the repository's local build and test commands directly, or configure an origin remote (the working-tree copy is never used silently)`
      : `no origin remote is configured; inspect the pin files committed on origin/${base} or run the repository's local build and test commands directly (the working-tree copy is never used silently)`;
  }
  return undefined;
}

function refuseChecks(root: string, base: string, refused: ContextRefusal, env: NodeJS.ProcessEnv, gitEnv: NodeJS.ProcessEnv): { refused: string } {
  const needsOfflineFix = refused.code === 'POLICY_SOURCE_UNAVAILABLE' && (!refused.fix || /\bgit\s+fetch\b/i.test(refused.fix));
  const fix = needsOfflineFix ? (offlinePolicyFix(root, base, refused.message, env, gitEnv) ?? refused.fix) : refused.fix;
  const effective: ContextRefusal = fix !== undefined ? { ...refused, fix } : refused;
  return { refused: describeRefusal(effective, base, 'gstack-checks').line };
}

/**
 * Resolve the base branch for gstack-checks: explicit --base, else origin/HEAD, PR base,
 * origin/main, or origin/master via defaultBaseBranch (local-only when GSTACK_OFFLINE is set),
 * falling back to local main/master when no remote base exists so master-only checkouts do
 * not default to origin/main.
 */
export function resolveChecksBase(root: string, explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (explicit && explicit.trim()) return explicit.trim().replace(/^origin\//, '');
  const gitEnv = { ...env, GIT_TERMINAL_PROMPT: '0' };
  const found = defaultBaseBranch(root, undefined, env);
  if (found.branch) return found.branch;
  if (found.skipped) {
    process.stderr.write(`gstack: ${noDefaultBaseLine(found.skipped)}\n`);
    return 'main';
  }
  for (const name of ['main', 'master']) {
    if (spawnSync('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${name}^{commit}`], { cwd: root, env: gitEnv, stdio: 'ignore', timeout: 10_000 }).status === 0) {
      return name;
    }
  }
  const sym = spawnSync('git', ['symbolic-ref', '--quiet', 'HEAD'], { cwd: root, env: gitEnv, encoding: 'utf8', timeout: 10_000 });
  if (sym.status === 0) {
    const headBranch = (sym.stdout ?? '').trim().replace(/^refs\/heads\//, '');
    if (headBranch === 'main' || headBranch === 'master') return headBranch;
  }
  return 'main';
}

function openLocalScratch(root: string, env: NodeJS.ProcessEnv, explain: string[]): string {
  const runId = scratchRunId();
  try { return createScratch(defaultScratchRoot(root, env), runId); }
  catch (e: any) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gstack-checks-${runId}-`));
    explain.push(`scratch: state root not writable (${e?.message ?? e}); using ${dir}`);
    return dir;
  }
}

/**
 * Local-only fallback context for gstack-checks when origin/<base> is unavailable (offline or no remote).
 * Never reads an unreviewed working-tree .gstack/pregate.json and marks configLabel as 'local-fallback'
 * so status never claims remote base policy parity. Returns null when HEAD has no commits yet.
 */
function buildLocalFallback(
  root: string,
  base: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  gitEnv: NodeJS.ProcessEnv,
  reason: string,
): Loaded | { refused: string } | null {
  const gitOut = (args: string[]): string => {
    const r = spawnSync('git', args, { cwd: root, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 });
    return r.status === 0 ? (r.stdout ?? '').trim() : '';
  };
  const head = gitOut(['rev-parse', '--verify', '--quiet', '--end-of-options', 'HEAD^{commit}']);
  if (!head) return null;
  const fp = wtreeFingerprint({ cwd: root, env });
  if ('error' in fp) return { refused: describeRefusal(wtreeRefusal(fp), base, 'gstack-checks').line };
  const currentBranch = gitOut(['symbolic-ref', '--quiet', 'HEAD']).replace(/^refs\/heads\//, '');
  const localBaseSha = currentBranch !== base
    ? gitOut(['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${base}^{commit}`])
    : '';
  const mergeBase = localBaseSha ? (gitOut(['merge-base', localBaseSha, head]) || head) : head;
  const baseRef = localBaseSha && mergeBase !== head ? base : 'HEAD';
  const baseSha = baseRef === base ? localBaseSha : head;
  const explain = [`policy: local-fallback (${reason})`];
  const scratch = openLocalScratch(root, env, explain);
  const ctx: PregateContext = {
    repoRoot: root,
    base,
    baseRef,
    baseSha,
    mergeBase,
    head,
    wtree: fp.tree,
    touched: touchedFiles(root, mergeBase),
    config: DEFAULT_CONFIG,
    configLabel: 'local-fallback',
    configKind: 'none',
    policyDeclaresLanes: false,
    scratch,
    configFile: PREGATE_CONFIG_PATH,
    registry: { entries: [] },
    registryLabel: 'local-fallback (no .gstack/generated.json)',
    lanes: [],
    platform: process.platform,
    allowRepoCommands: true,
    timeoutMs,
    timeoutSource: '--timeout',
    stallTimeoutMs: DEFAULT_STALL_TIMEOUT_S * 1000,
    progress: () => {},
    cores: Number.MAX_SAFE_INTEGER,
    testBackend: 'local',
    policyFrom: 'base',
    remote: null,
    env,
    explain,
  };
  const checks = detectChecks(root);
  const testRunner = detectLocalTestRunner(root);
  const plan = planLocalFallbackTests(ctx, testRunner, false);
  return {
    ctx,
    checks,
    set: commandSet(root, checks, ctx.config, testRunner, plan.extraRunners),
    localFallback: { reason, testRunner, extraRunners: plan.extraRunners },
  };
}

/** The pregate context /build-check runs under: the base policy, tests local whatever the core count, no remote gate, quiet progress. */
export function load(root: string, base: string | undefined, timeoutMs: number, env: NodeJS.ProcessEnv = process.env): Loaded | { refused: string } {
  const b = resolveChecksBase(root, base, env);
  const gitEnv = { ...env, GIT_TERMINAL_PROMPT: '0' };
  const hasRef = (ref: string) => spawnSync('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', ref], { cwd: root, env: gitEnv, stdio: 'ignore', timeout: 10_000 }).status === 0;
  const hasRemoteBase = hasRef(`refs/remotes/origin/${b}^{commit}`);
  const hasSpoofedOrigin = hasRef(`refs/tags/origin/${b}^{commit}`) || hasRef(`refs/heads/origin/${b}^{commit}`);
  if (hasSpoofedOrigin) {
    return refuseChecks(root, b, hasRemoteBase
      ? {
          code: 'POLICY_SOURCE_UNAVAILABLE',
          message: `origin/${b} is ambiguous with a local tag or branch`,
          fix: `remove or rename the conflicting local tag or branch named origin/${b} so it resolves unambiguously to refs/remotes/origin/${b}`,
        }
      : {
          code: 'POLICY_SOURCE_UNAVAILABLE',
          message: `origin/${b} is not a resolvable commit`,
        }, env, gitEnv);
  }
  if (!hasRemoteBase) {
    const anyOrigin = !isOfflineEnv(env) && Boolean(base) && (spawnSync('git', ['for-each-ref', '--count=1', 'refs/remotes/origin'], { cwd: root, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).stdout ?? '').trim().length > 0;
    if (!anyOrigin) {
      const fallback = buildLocalFallback(root, b, timeoutMs, env, gitEnv, `origin/${b} is not a resolvable commit`);
      if (fallback) return fallback;
    }
    if (!base) return refuseChecks(root, b, { code: 'POLICY_SOURCE_UNAVAILABLE', message: `origin/${b} is not a resolvable commit` }, env, gitEnv);
  }
  const loaded = buildContext({ repoRoot: root, base: b, policyFrom: 'base', allowRepoCommands: true, timeoutMs, cores: Number.MAX_SAFE_INTEGER, testBackend: 'local', remote: null, userConfigPath: defaultUserConfigPath(root), env, progress: () => {} });
  if ('refused' in loaded) return refuseChecks(root, b, loaded.refused, env, gitEnv);
  const checks = detectChecks(root);
  return { ctx: loaded.ctx, checks, set: commandSet(root, checks, loaded.ctx.config) };
}



async function runCommand(ctx: PregateContext, check: Check, dir: string, timeoutMs: number, maxFailLines: number): Promise<Outcome> {
  const log = path.join(dir, `${check.name}.log`);
  fs.writeFileSync(log, '', { mode: 0o600 });
  const r = await supervise({ command: check.command, cwd: ctx.repoRoot, env: { ...ctx.env, CI: ctx.env.CI ?? '1' }, log, deadline: Date.now() + timeoutMs, stallMs: ctx.stallTimeoutMs, label: check.name, progress: () => {} });
  if (r.outcome === 'exited' && r.exit === 0) return { name: check.name, ms: r.ms, log, verdict: 'PASS', detail: 'exit 0', lines: [] };
  const base = { name: check.name, ms: r.ms, log, lines: readFailureExcerpt(log, r.start, r.end, maxFailLines) };
  if (r.outcome === 'timeout' || r.outcome === 'stalled') return { ...base, verdict: 'TIMEOUT', detail: r.outcome === 'stalled' ? `no output for ${ctx.stallTimeoutMs / 1000} s` : `over ${timeoutMs / 1000} s` };
  if (r.outcome === 'spawn-failed') return { ...base, verdict: 'ENV', detail: r.error ?? 'could not start' };
  const env = classifyCommandEnvironment(check.command, readRange(log, r.start, r.end), r.exit, ctx.env);
  const detail = r.exit === null ? `killed by ${r.signal ?? 'a signal'}` : `exit ${r.exit}`;
  return env ? { ...base, verdict: 'ENV', detail: `${env.kind}: ${env.evidence}` } : { ...base, verdict: 'FAIL', detail };
}

const MAX_CONTEXT_LINE_CHARS = 400;

function boundContextLine(line: string): string {
  return line.length > MAX_CONTEXT_LINE_CHARS ? `${line.slice(0, MAX_CONTEXT_LINE_CHARS)}… (+${line.length - MAX_CONTEXT_LINE_CHARS} chars)` : line;
}

function budgetTodos(todos: readonly string[], budget: number): string[] {
  if (!todos.length || budget <= 0) return [];
  if (todos.length <= budget) return [...todos];
  const shown = budget > 1 ? todos.slice(0, budget - 1) : [];
  const omitted = todos.length - shown.length;
  return [...shown, `... ${omitted}${shown.length ? ' more' : ''} TODO line(s) omitted ...`];
}

function extractLanesContext(lines: string[] | undefined, maxLines = Infinity): string[] {
  if (!lines?.length || maxLines <= 0) return [];
  const preHeaders: string[] = [];
  const starter: string[] = [];
  const todos: string[] = [];
  const postHeaders: string[] = [];
  let inStarter = false;
  let afterStarter = false;
  let sawStarter = false;
  for (const line of lines) {
    if (line.startsWith('PREGATE_STARTER: begin ')) {
      inStarter = true;
      afterStarter = false;
      sawStarter = true;
    }
    if (inStarter) {
      starter.push(boundContextLine(line));
      if (line === 'PREGATE_STARTER: end') {
        inStarter = false;
        afterStarter = true;
      }
      continue;
    }
    if (afterStarter && line.startsWith('TODO ')) {
      todos.push(boundContextLine(line));
      continue;
    }
    afterStarter = false;
    if (
      line.startsWith('no policy:') ||
      line.startsWith('no lane policy:') ||
      line.startsWith('not run:') ||
      line.startsWith('requires-remote ') ||
      line.startsWith('environment: ')
    ) {
      (sawStarter ? postHeaders : preHeaders).push(boundContextLine(line));
    }
  }
  const total = preHeaders.length + starter.length + todos.length + postHeaders.length;
  if (total <= maxLines) return [...preHeaders, ...starter, ...todos, ...postHeaders];
  const keptPre = preHeaders.slice(0, maxLines);
  const keptPost = postHeaders.slice(0, Math.max(0, maxLines - keptPre.length));
  const rem = Math.max(0, maxLines - keptPre.length - keptPost.length);
  if (rem === 0) return [...keptPre, ...keptPost];
  const minTodoSlot = todos.length > 0 ? 1 : 0;
  if (starter.length + minTodoSlot <= rem) {
    return [...keptPre, ...starter, ...budgetTodos(todos, rem - starter.length), ...keptPost];
  }
  if (rem === 1 && starter.length > 0 && todos.length > 0) {
    return [...keptPre, `PREGATE_STARTER: omitted (${starter.length} lines, ${todos.length} TODO line(s); run gstack-pregate init to generate .gstack/pregate.json)`, ...keptPost];
  }
  const starterSummary = starter.length > 0 ? [`PREGATE_STARTER: omitted (${starter.length} lines; run gstack-pregate init to generate .gstack/pregate.json)`] : [];
  return [...keptPre, ...starterSummary, ...budgetTodos(todos, rem - starterSummary.length), ...keptPost];
}

async function runTests(ctx: PregateContext, maxFailLines: number): Promise<Outcome> {
  const started = Date.now();
  const sel = selectLanes(ctx);
  if (sel.localTests.length > MAX_LOCAL_TESTS) return { name: TESTS, verdict: 'TOO_BROAD', ms: Date.now() - started, detail: `pregate selected ${sel.localTests.length} test files (over ${MAX_LOCAL_TESTS}) and ran none of them; run the jobs CI runs on a pull request that can run here`, lines: [] };
  const r = await withFingerprint(ctx, 'lanes', 'tests', () => lanesCheck.run(ctx));
  const v = testVerdict(r);
  const hasRawLog = v.verdict !== 'PASS' && Boolean(r.log && r.logRange);
  const context = hasRawLog && maxFailLines > QUICK_RED_LINES ? extractLanesContext(r.lines, Math.max(0, maxFailLines - QUICK_RED_LINES)) : [];
  const excerptBudget = context.length ? Math.max(QUICK_RED_LINES, maxFailLines - context.length) : maxFailLines;
  const excerpt = hasRawLog ? readFailureExcerpt(r.log!, r.logRange!.start, r.logRange!.end, excerptBudget) : [];
  const lines = v.verdict === 'PASS' ? [] : excerpt.length ? [...excerpt, ...context] : boundFailureLines(r.lines ?? [], maxFailLines);
  return { name: TESTS, ms: Date.now() - started, ...v, ...(r.log ? { log: r.log } : {}), lines };
}

async function runTestsForLoaded(l: Loaded, dir: string, timeoutMs: number, maxFailLines: number): Promise<Outcome> {
  const scopedCtx = { ...l.ctx, timeoutMs: Math.min(l.ctx.timeoutMs, timeoutMs) };
  if (!l.localFallback) return runTests(scopedCtx, maxFailLines);
  const runner = l.localFallback.testRunner;
  const plan = planLocalFallbackTests(scopedCtx, runner, true);
  if (plan.mode === 'unmapped-no-base') {
    return {
      name: TESTS,
      verdict: 'UNMAPPED',
      ms: 0,
      detail: `no local base branch or manifest test runner to select committed tests on ${l.ctx.base}; declare a test command or work on a branch off ${l.ctx.base}`,
      lines: [],
    };
  }
  if (plan.mode === 'too-broad') {
    return { name: TESTS, verdict: 'TOO_BROAD', ms: 0, detail: `pregate selected ${plan.count} test files (over ${MAX_LOCAL_TESTS}) and ran none of them; run the jobs CI runs on a pull request that can run here`, lines: [] };
  }
  if (plan.mode === 'pregate-only') {
    const pregateCtx = plan.otherTouched ? { ...scopedCtx, touched: plan.otherTouched } : scopedCtx;
    return runTests(pregateCtx, maxFailLines);
  }
  if (plan.mode === 'both' && runner) {
    const deadline = Date.now() + timeoutMs;
    const eco = await runLocalFallbackTests(scopedCtx, runner, dir, timeoutMs, maxFailLines);
    const remaining = deadline - Date.now();
    const other: Outcome = remaining <= 0
      ? { name: TESTS, verdict: 'TIMEOUT', ms: 0, detail: "not started: the run's time budget ran out", lines: [] }
      : await runTests({ ...scopedCtx, touched: plan.otherTouched, timeoutMs: Math.min(scopedCtx.timeoutMs, remaining) }, maxFailLines);
    return mergeTestOutcomes(eco, other, maxFailLines);
  }
  return runLocalFallbackTests(scopedCtx, runner!, dir, timeoutMs, maxFailLines);
}

/** No declared check, no pregate policy and no test the no-policy selection finds: there is nothing to run, and nothing executes to find that out. */
export function nothingToRun(l: Loaded): boolean {
  return !l.checks.length && !l.localFallback?.testRunner && l.ctx.configKind === 'none' && !Object.keys(l.ctx.config.selection ?? {}).length && selectLanes(l.ctx).localTests.length === 0;
}

/** Run the checks (filtered by only) and the pregate-selected tests, then write the ledger. The caller has already checked consent. */
export async function runChecks(l: Loaded, o: RunOptions): Promise<{ outcomes: Outcome[]; ledger: Ledger }> {
  const want = (name: string) => !o.only?.length || o.only.includes(name);
  const file = ledgerPath(o.root, o.env);
  const dir = path.join(path.dirname(file), 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const outcomes: Outcome[] = [];
  const left = () => Math.min(o.timeoutMs, (o.deadline ?? Infinity) - Date.now());
  const maxFailLines = o.maxFailLines ?? MAX_FAIL_LINES;
  const spent = (name: string): Outcome => ({ name, verdict: 'TIMEOUT', ms: 0, detail: 'not started: the run\'s time budget ran out', lines: [] });
  for (const check of l.checks) if (want(check.name)) outcomes.push(left() > 0 ? await runCommand(l.ctx, check, dir, left(), maxFailLines) : spent(check.name));
  if (want(TESTS)) outcomes.push(left() > 0 ? await runTestsForLoaded(l, dir, left(), maxFailLines) : spent(TESTS));
  const after = wtreeFingerprint({ cwd: o.root, env: o.env });
  const moved = 'error' in after || after.tree !== l.ctx.wtree;
  const final = moved ? outcomes.map(x => (x.verdict === 'PASS' || x.verdict === 'DEFERRED' ? { ...x, verdict: 'INCOMPLETE' as Verdict, detail: 'the working tree changed during the run; rerun' } : x)) : outcomes;
  const prior = readLedger(file);
  const basis = basisOf(l.ctx);
  const same = !!prior && prior.tree === l.ctx.wtree && prior.set === l.set && prior.basis === basis;
  const keep = same ? prior!.results.filter(p => !final.some(f => f.name === p.name)) : [];
  const tests = final.find(f => f.name === TESTS);
  const unsupported = tests ? tests.unsupported ?? [] : same ? prior!.unsupported ?? [] : [];
  const ledger: Ledger = { tree: l.ctx.wtree, set: l.set, basis, at: new Date().toISOString(), results: [...keep, ...final.map(f => ({ name: f.name, verdict: f.verdict }))], notCovered: tests ? tests.notCovered ?? [] : same ? prior!.notCovered : [], ...(unsupported.length ? { unsupported } : {}) };
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  return { outcomes: final, ledger };
}

/** The quick pass's last line: FAIL on a red, PASS when something passed and nothing is red, else skipped. Deferred tiers and unsupported files are always disclosed as not run here. */
export function quickLine(outcomes: readonly Outcome[]): { line: string; red: Outcome[] } {
  const red = outcomes.filter(o => o.verdict === 'FAIL' || o.verdict === 'ZERO_RUN' || o.verdict === 'INCOMPLETE' || o.verdict === 'TIMEOUT');
  const passed = outcomes.filter(o => o.verdict === 'PASS');
  const notRun = outcomes.filter(o => o.verdict !== 'PASS' && !red.includes(o)).map(o => (
    o.verdict === 'DEFERRED' && o.notCovered?.length ? `${o.name} DEFERRED (not run here: ${o.notCovered.join(', ')})` : `${o.name} ${o.verdict}`
  ));
  const unsupportedOnPassed = [...new Set(passed.flatMap(o => o.unsupported ?? []))].sort();
  const unsupSet = new Set(unsupportedOnPassed);
  const deferredOnPassed = [...new Set(passed.flatMap(o => (o.notCovered ?? []).filter(x => !unsupSet.has(x))))].sort();
  const secs = (outcomes.reduce((sum, o) => sum + o.ms, 0) / 1000).toFixed(1);
  const redLabel = (o: Outcome) => o.verdict === 'FAIL' ? o.detail : o.verdict === 'INCOMPLETE' && o.unsupported?.length ? `INCOMPLETE (unsupported by declared runner: ${o.unsupported.join(', ')})` : o.verdict;
  if (red.length) return { red, line: `VERIFY FAIL: ${red.map(o => `${o.name} ${redLabel(o)}`).join(', ')}${red[0].log ? `; log ${red[0].log}` : ''}` };
  if (!passed.length) return { red, line: `VERIFY skipped: nothing ran to a result (${notRun.join(', ') || 'no checks'})` };
  const notes = [
    ...(notRun.length ? [`not run: ${notRun.join(', ')}`] : []),
    ...(deferredOnPassed.length ? [`not run here: ${deferredOnPassed.join(', ')}`] : []),
    ...(unsupportedOnPassed.length ? [`not run here (unsupported by declared runner): ${unsupportedOnPassed.join(', ')}`] : []),
  ];
  return { red, line: `VERIFY PASS: ${passed.map(o => o.name).join(', ')} in ${secs}s${notes.length ? ` (${notes.join('; ')})` : ''}` };
}

function deferredCiLanes(l: Loaded, notCovered: readonly string[]): string {
  return notCovered.map(tier => {
    if (l.ctx.lanes.some(lane => lane.id === tier)) return tier;
    const prefix = tier.replace(/\/\*\*?$/, '');
    const boundary = new RegExp(`(?:^|[\\s'"=])${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[/\\s'"*]|$)`);
    const matched = l.ctx.lanes
      .filter(lane => lane.runsTests && (lane.commands.some(c => boundary.test(c)) || lane.testFiles.some(f => f === prefix || f.startsWith(`${prefix}/`))))
      .map(lane => lane.id);
    if (matched.length) return `${matched.join(', ')} (${tier})`;
    if (l.ctx.config.remote_gate) return `pregate.json/remote_gate (${tier})`;
    return `${tier} CI tier`;
  }).join(', ');
}

/** READY_FOR_SHIP only when the ledger is for this tree, command set, and verdict basis, and every local check passed (disclosing any deferred/remote CI tiers). */
export function status(l: Loaded, ledger: Ledger | null): { ready: boolean; line: string } {
  const tree = l.ctx.wtree.slice(0, 12);
  const notReady = (why: string) => ({ ready: false, line: `NOT_READY tree=${tree}: ${why}` });
  if (!ledger) return notReady('no gstack-checks run recorded; run gstack-checks run');
  if (ledger.tree !== l.ctx.wtree) return notReady(`the last run was at ${ledger.tree.slice(0, 12)}; run gstack-checks run`);
  if (ledger.set !== l.set) return notReady('the check set changed since the last run; run gstack-checks run');
  if (ledger.basis !== basisOf(l.ctx)) return notReady(`the base, pregate policy, or verdict rules changed since the last run (now ${l.ctx.configLabel}); run gstack-checks run`);
  const needed = [...l.checks.map(c => c.name), TESTS];
  const gaps = needed.map(n => [n, ledger.results.filter(r => r.name === n).map(r => r.verdict).find(v => v !== 'PASS') ?? (ledger.results.some(r => r.name === n) ? 'PASS' : 'not run')] as const).filter(([, v]) => v !== 'PASS');
  const unsupported = ledger.unsupported ?? [];
  const unsupNote = unsupported.length ? ` (not run here; unsupported by declared runner, not owned by CI: ${unsupported.join(', ')})` : '';
  const deferredOnly = !l.localFallback && !unsupported.length && gaps.length === 1 && gaps[0]![0] === TESTS && gaps[0]![1] === 'DEFERRED' && ledger.notCovered.length > 0;
  if (deferredOnly) {
    const passedChecks = l.checks.map(c => c.name);
    const ci = deferredCiLanes(l, ledger.notCovered);
    return { ready: true, line: `READY_FOR_SHIP tree=${tree} checks=${passedChecks.join(',') || 'none'} tests=DEFERRED not_covered=${ledger.notCovered.join(',')} (not run here; cleared by CI: ${ci})` };
  }
  if (gaps.length) return notReady(`${gaps.map(([n, v]) => `${n}=${v}`).join(' ')}${unsupNote}`);
  if (l.localFallback) {
    return { ready: true, line: `READY_LOCAL tree=${tree} checks=${needed.join(',')} policy=${l.ctx.configLabel} not_covered=remote-base-policy` };
  }
  return { ready: true, line: `READY_FOR_SHIP tree=${tree} checks=${needed.join(',')} not_covered=${ledger.notCovered.join(',') || 'none'}${unsupNote}` };
}
