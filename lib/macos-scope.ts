/**
 * macos-scope — does a pull request need free-tests.yml's macos-named-regressions job? (GST-4288; docs/pregate.md#macos-scope)
 *
 * GitHub's personal-account macOS runners queue for 20 minutes or more, so a pull request that cannot reach the macOS
 * named regressions skips that job. The job runs when any changed path (a rename's or deletion's old path included):
 *   - matches MACOS_ALWAYS_RUN: the workflow and its actions, install and build inputs, bun's test preload, browse/,
 *     the skill files and resolvers the zsh and probe tests walk, the helpers the job's tests drive, the pin files and
 *     this classifier; or
 *   - is in macosClosure: the files the job's test files and MACOS_ENTRY_POINTS reach through runtime imports
 *     (type-only imports never run), through quoted repo paths in the test files, the test-tree helpers they import
 *     directly, bin/ entrypoints and shell scripts (a test spawns a bin, a bin sources a sibling), through the
 *     unquoted, `$VAR/`- and `$(dirname "$0")/`-prefixed repo paths a shell script runs (scripts/build.sh's
 *     `bash scripts/x.sh`), through
 *     lib/pregate/import-graph.ts's bin naming convention and declared `dependencies`. A template change needs no rule
 *     of its own: the check-freshness CI check requires its regenerated outputs in the same diff.
 * An empty diff, more than MACOS_SCOPE_MAX_FILES paths, a workflow that names no macOS test files, a base policy git
 * cannot read, and any error also run it. Pregate's lane selection is looser on purpose (a literal path in any helper or
 * type-only import selects a test); a pull request run that skipped the job is still a green run of free-tests.yml for
 * `gstack-pregate clear --remote free-tests.yml/macos-named-regressions --run-url`. The `dependencies` come from
 * `base`; CI runs the base branch's copy (bin/gstack-macos-scope) on the merge commit, so a branch cannot change the
 * rule that judges it, and push and dispatch runs never skip.
 */
import { spawnSync } from './spawn-sync';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { matchesAny } from './ship-policy';
import { readDiff, type DiffEntry } from './docs-only';
import { parseConfig, PREGATE_CONFIG_PATH } from './pregate/config';
import { buildGraph, pathAliasResolver, referencesIn } from './pregate/import-graph';
import { discoverLanes } from './pregate/workflows';

export const MACOS_LANE = 'free-tests.yml/macos-named-regressions';
export const MACOS_SCOPE_MAX_FILES = 300;

/** Paths whose change always runs the macOS job: what it installs, builds and drives outside its test files, and the rule itself. */
export const MACOS_ALWAYS_RUN: readonly string[] = [
  '.github/workflows/free-tests.yml', '.github/actions/**',
  'package.json', 'bun.lock', 'tsconfig.json', 'bunfig.toml', 'test-setup.ts', 'setup', 'scripts/build*', 'scripts/ci-*',
  '**/SKILL.md', '**/*.md.tmpl', 'scripts/resolvers/**',
  'browse/**',
  'bin/gstack-codex-probe*', 'bin/gstack-settings-hook*', 'bin/gstack-memory-ingest*', 'bin/gstack-design-detect*',
  'bin/gstack-paths*', 'bin/gstack-state-root*', 'bin/gstack-bun-version*', 'ubicloud/**',
  '.gstack/pregate.json', '.gstack/always-run.json', '.gstack/generated.json',
  'bin/gstack-macos-scope', 'lib/macos-scope.ts', 'lib/pregate/import-graph.ts', 'lib/pregate/workflows.ts',
];

/** Files the job runs outside its test files: `bun run build` and the zsh Codex probe step. */
export const MACOS_ENTRY_POINTS: readonly string[] = ['scripts/build.sh', 'bin/gstack-codex-probe'];

export interface MacosScope { run: boolean; reason: string; files: number; tests: string[] }
/** `files` reached, the directory prefixes reached (every path under one counts), and the first file that reached each one. */
export interface MacosClosure { files: Set<string>; prefixes: string[]; via: Map<string, string> }

const TYPE_ONLY = /^\s*(?:import|export)\s+type\b[^;'"]*?\bfrom\s+['"][^'"]+['"];?/gm;
const TEST_HELPER = /(?:^|\/)(?:test|tests|__tests__)\/.*\.[cm]?[jt]sx?$/;
const MAX_BYTES = 2 * 1024 * 1024;
const SHELL_FILE = /\.(?:sh|bash|zsh)$/;
const SHEBANG_SHELL = /^#!.*\b(?:ba|z|da)?sh\b/;
const SHELL_PATH = /(?:(\$\{?\w+\}?\/|[)"}]\/)|(?<![\w.@+/-]))([\w.@+-]+(?:\/[\w.@+-]+)*)/g;

/**
 * Every repo file `roots` reach (see the header). `gone` are deleted or renamed-away paths that resolve as files so a
 * reference to one is still found. Literal paths count only from a root test file, a test-tree file a root imports
 * directly, a bin/ entrypoint or a shell script, so a data table a helper imports never makes every file it names a hub.
 */
export function macosClosure(root: string, roots: readonly string[], o: { gone?: string[]; declarations?: Record<string, string[]> } = {}): MacosClosure {
  const graph = buildGraph(root, { declarations: o.declarations, extraFiles: o.gone });
  const all = [...graph.files];
  const dirs = new Set<string>();
  for (const f of all) for (let d = path.posix.dirname(f); d && d !== '.'; d = path.posix.dirname(d)) dirs.add(d);
  const aliases = pathAliasResolver(root, all);
  const named = new Map<string, string[]>();
  for (const [dependency, edges] of graph.reverse) for (const e of edges) if (e.via === 'convention' || e.via === 'declared') named.set(e.from, [...(named.get(e.from) ?? []), dependency]);
  const rootSet = new Set(roots);
  const direct = new Set<string>();
  const literals = (f: string) => rootSet.has(f) || direct.has(f) || f.startsWith('bin/') || /\.(?:sh|bash)$/.test(f);
  const files = new Set(roots);
  const prefixes = new Set<string>();
  const via = new Map<string, string>();
  const queue = [...roots];
  const reach = (target: string, from: string) => {
    if (graph.files.has(target)) {
      if (rootSet.has(from) && TEST_HELPER.test(target)) direct.add(target);
      if (!files.has(target)) { files.add(target); via.set(target, from); queue.push(target); }
      return;
    }
    const prefix = target.replace(/\/?\*\*$/, '');
    if (!prefix || prefixes.has(prefix)) return;
    prefixes.add(prefix);
    via.set(`${prefix}/`, from);
    for (const f of all) if (f.startsWith(`${prefix}/`)) reach(f, from);
  };
  while (queue.length) {
    const file = queue.shift()!;
    let source = '';
    try { const st = fs.statSync(path.join(root, file)); if (st.isFile() && st.size <= MAX_BYTES) source = fs.readFileSync(path.join(root, file), 'utf8'); } catch { /* gone or unreadable: only its own path counts */ }
    const refs = source ? referencesIn(graph.files, dirs, file, source.replace(TYPE_ONLY, ''), aliases.aliasesFor(file)) : [];
    for (const r of refs) if (r.via !== 'literal' || literals(file)) reach(r.target, file);
    if (source && (SHELL_FILE.test(file) || SHEBANG_SHELL.test(source.slice(0, 200)))) {
      for (const m of source.replace(/^\s*#.*$/gm, '').matchAll(SHELL_PATH)) {
        if ((!m[1] && !m[2]!.includes('/')) || /\.(?:md|txt)$/.test(m[2]!)) continue;
        for (const target of [m[2]!, path.posix.join(path.posix.dirname(file), m[2]!)]) if (graph.files.has(target)) reach(target, file);
      }
    }
    for (const target of named.get(file) ?? []) reach(target, file);
  }
  return { files, prefixes: [...prefixes].sort(), via };
}

/** How `file` was reached, root first, for the reason line. */
function chain(c: MacosClosure, file: string): string {
  const out = [file];
  for (let cur = file; c.via.has(cur) && out.length < 12;) { cur = c.via.get(cur)!; out.push(cur); }
  return out.reverse().join(' -> ');
}

/** The decision for `entries` against the checkout at `root`, under the base's `dependencies` declarations. */
export function decideMacosScope(root: string, entries: readonly DiffEntry[], declarations?: Record<string, string[]>): MacosScope {
  const run = (reason: string, tests: string[] = []): MacosScope => ({ run: true, reason, files: entries.length, tests });
  if (!entries.length) return run('the diff is empty');
  if (entries.length > MACOS_SCOPE_MAX_FILES) return run(`${entries.length} changed paths, over ${MACOS_SCOPE_MAX_FILES}`);
  const paths = [...new Set(entries.flatMap(e => [e.path, ...(e.from ? [e.from] : [])]))];
  const always = paths.find(p => matchesAny(MACOS_ALWAYS_RUN, p));
  if (always) return run(`${always} always runs the macOS job`);
  const lane = discoverLanes(root, 'linux').find(l => l.id === MACOS_LANE);
  if (!lane || lane.tier !== 'platform' || !lane.testFiles.length) return run(`${MACOS_LANE} names no test files in the workflow`);
  const tests = lane.testFiles;
  const gone = entries.flatMap(e => [e.status === 'D' ? e.path : null, e.from ?? null]).filter((p): p is string => !!p);
  const c = macosClosure(root, [...tests, ...MACOS_ENTRY_POINTS], { gone, declarations });
  const inClosure = (p: string) => c.files.has(p) || c.prefixes.some(d => p.startsWith(`${d}/`));
  const hit = paths.find(inClosure);
  if (hit) return run(`${hit} reaches the macOS job: ${chain(c, hit)}`, tests);
  return { run: false, reason: `no changed path reaches the ${tests.length} macOS test files or the job's own inputs (${c.files.size} files reached)`, files: entries.length, tests: [] };
}

/** The base revision's copy of `file`: its text, '' when the base has none, or null when git cannot tell. */
function pinAt(root: string, rev: string, file: string): string | null {
  const shown = spawnSync('git', ['show', `${rev}:${file}`], { cwd: root, encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
  if (shown.status === 0 && !shown.error) return shown.stdout;
  const listed = spawnSync('git', ['ls-tree', '--name-only', rev, '--', file], { cwd: root, encoding: 'utf8', timeout: 60_000 });
  return listed.status === 0 && !listed.error && !listed.stdout.trim() ? '' : null;
}

/** Whether the change from `base` to `head` (the checked-out commit) runs the macOS job. Never throws: a failure runs it. */
export function classifyMacosScope(o: { root: string; base: string; head: string }): MacosScope {
  const run = (reason: string): MacosScope => ({ run: true, reason, files: 0, tests: [] });
  try {
    const sha = (rev: string) => { const r = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { cwd: o.root, encoding: 'utf8', timeout: 30_000 }); return r.status === 0 ? r.stdout.trim() : ''; };
    const head = sha(o.head);
    if (!head || head !== sha('HEAD')) return run(`${o.head} is not the checked-out commit, whose files the closure reads`);
    const text = pinAt(o.root, o.base, PREGATE_CONFIG_PATH);
    if (text === null) return run(`git cannot read ${o.base}:${PREGATE_CONFIG_PATH}`);
    const config = text ? parseConfig(text) : null;
    if (config?.errors.length) return run(`${o.base}:${PREGATE_CONFIG_PATH} is invalid: ${config.errors[0]!.message}`);
    return decideMacosScope(o.root, readDiff(o.root, o.base, o.head), config?.config.dependencies);
  } catch (e) {
    return run(`classifier error: ${String((e as Error)?.message ?? e).split('\n')[0]!.slice(0, 300)}`);
  }
}
