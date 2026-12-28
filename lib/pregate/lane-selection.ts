/**
 * pregate/lane-selection — from touched files to the tests that must run and
 * the platform lanes that must run them (plan C8 `lanes`). Mapping goes
 * through lib/pregate/import-graph.ts plus the generated-file registry (a
 * touched template selects the tests of its rendered outputs). Lane file
 * sets come from the workflow files: literal test paths in run steps, or the
 * runner-owned selection manifest `.gstack/pregate.json` declares for a
 * planner-computed matrix. Every uncertainty widens the selection.
 */
import { spawnSync } from '../spawn-sync';
import { GENERATED_PATH } from '../regen';
import { runBashSync } from '../script-invocation';
import { matchesAny } from '../ship-policy';
import { ALWAYS_RUN_PATH, alwaysRunTests, parseAlwaysRun } from './always-run';
import { PREGATE_CONFIG_PATH } from './config';
import { isDocsEmptyLane, isInertNoTests, isProtectedTree } from './docs-lane';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildGraph, isTestFile, listRepoFiles, testsFor, type Graph } from './import-graph';
import { extractMarkdownLinkTargets, hasSpecialLinkSite, resolveMarkdownTarget } from './markdown-links';
import { playwrightOwned } from './playwright-spec';
import { stampFileKind, versionStampOnly } from './stamp-only';
import type { PregateContext, RemoteObligation } from './types';
import type { Lane } from './workflows';

export { ALWAYS_RUN_PATH, alwaysRunTests, extractMarkdownLinkTargets, parseAlwaysRun, resolveMarkdownTarget };

/** A glob naming a folder inside a test directory (`tests/live/**`, never `test/**` or a single file): its `[]` declaration keeps the tests under it out of the local lane. */
const TEST_SUBTREE = /(?:^|\/)(?:test|tests|spec|__tests__)\/[^*?[{/]+\//;

/** A declared test tree: a `[]` on a folder inside a test directory, or a `local_skip` glob, whose selected tests (only Playwright specs, for local_skip) the local lane leaves out. */
export interface DeclaredTier { glob: string; source: 'dependencies' | 'local_skip'; tests: string[] }

/**
 * The policy's `local_skip` globs as declared tiers (none for a bootstrap head policy) and a cached test for positive evidence that
 * Playwright owns a file (playwrightOwned, stricter than the check that routes a file to `playwright test`), so a local_skip glob never
 * leaves out a unit test or an ambiguous file. A glob matching no test file is named in `provenance`.
 */
function localSkipTiers(ctx: PregateContext, testFiles: readonly string[], provenance: string[]): { tiers: DeclaredTier[]; isSpec: (t: string) => boolean } {
  const globs = ctx.headBootstrap ? [] : ctx.config.local_skip ?? [];
  for (const glob of globs) if (!testFiles.some(t => matchesAny([glob], t))) provenance.push(`local_skip ${glob} matches no test file`);
  const cache = new Map<string, boolean>();
  const isSpec = (t: string) => { if (!cache.has(t)) cache.set(t, playwrightOwned(ctx.repoRoot, t)); return cache.get(t)!; };
  return { tiers: globs.map(glob => ({ glob, source: 'local_skip' as const, tests: [] })), isSpec };
}

/** A path the branch removed (deleted, or a rename's old name) that owes no lane, with why (`note`) and the files that lost their last test. */
export interface Removed { file: string; note: string; lostCoverage: string[] }

export interface Selection {
  /** Touched files with no lane and no `[]` declaration. */
  noLane: string[];
  /** Removed paths no remaining test selects that owe no lane, each named on its own line (issue #3529); other removals stay in noLane. */
  removed: Removed[];
  /** Markdown (and `empty_lanes` paths) with no import-graph test: the docs/no-tests empty lane. */
  emptyLane: string[];
  /** Assets and dotfile tool config with no import-graph test: files no runner loads, also an empty lane. */
  inert: string[];
  /** Release manifests whose diff against the merge base changes only version values (lib/pregate/stamp-only.ts): waived, no lane needed. */
  stampOnly: string[];
  /** Local-lane tests a `[]` declaration on a folder inside a test directory (TEST_SUBTREE) kept out, per glob: the repo runs them in their own tier. Never an always-run test; they stay in `tests`, `gateTests` and any remote obligation. */
  declaredTier: DeclaredTier[];
  /** Selected local tests under a local_skip glob that are not Playwright specs, per glob: local_skip never leaves them out, so they run. */
  localSkipKept: Array<{ glob: string; tests: string[] }>;
  /** Every test the touched files select, sorted. */
  tests: string[];
  /** Tests that run on this machine. */
  localTests: string[];
  /** The local selection before declared test trees were left out: what the remote gate and `test_backend` owe, since that exclusion is local-only. */
  gateTests: string[];
  /** Platform lanes this machine cannot run that select part of the set. */
  remote: RemoteObligation[];
  /** Tiers of the local lanes the selection touches. */
  tiersRan: string[];
  /** `lane id → files` for every lane whose set is known, plus `?` for planner-computed lanes without a manifest. */
  laneSets: Record<string, string[] | '?'>;
  provenance: string[];
}

/** One path-shaped token: framework route segments (`(group)`, `[id]`, `[...slug]`, `@slot`, `$param`, `+page`) stay whole. */
const PATH_TOKEN = /[\w.@()[\]$+~-]+(?:\/[\w.@()[\]$+~-]+)*/g;

/** Test files a selection manifest printed, in order: every path-shaped token the import graph calls a test file. */
export function manifestTestPaths(output: string): string[] {
  const found = new Set<string>();
  for (const line of output.split('\n')) {
    for (const [token] of line.matchAll(PATH_TOKEN)) {
      const bare = token.replace(/^\.\//, '');
      const trimmed = bare.replace(/^[([]+/, '').replace(/[)\].,]+$/, '');
      const hit = [bare, trimmed].find(isTestFile);
      if (hit) found.add(hit);
    }
  }
  return [...found];
}

/** Resolve one lane's test-file set: literal paths, then the declared selection manifest, else `?` when its matrix is an expression. */
export function laneFileSet(ctx: PregateContext, lane: Lane): string[] | '?' | 'all' {
  const files = new Set(lane.testFiles);
  const manifest = ctx.config.selection[lane.id];
  if (manifest) {
    if (!ctx.allowRepoCommands) { ctx.explain.push(`lane ${lane.id}: selection manifest \`${manifest}\` not run (pass --allow-repo-commands); treated as unknown`); return files.size ? [...files] : '?'; }
    const r = runBashSync(`set -o pipefail; ${manifest}`, { cwd: ctx.repoRoot, encoding: 'utf8', timeout: Math.min(ctx.timeoutMs, 300_000), maxBuffer: 64 * 1024 * 1024, env: ctx.env });
    if (r.error && r.status === null && r.signal === null) { ctx.explain.push(`lane ${lane.id}: selection manifest could not start (${r.error.message}); treated as unknown`); return '?'; }
    if (r.status !== 0) { ctx.explain.push(`lane ${lane.id}: selection manifest exited ${r.status}; treated as unknown`); return '?'; }
    for (const f of manifestTestPaths(r.stdout ?? '')) files.add(f);
    ctx.explain.push(`lane ${lane.id}: ${files.size} files from manifest \`${manifest}\``);
    return [...files];
  }
  if (lane.matrixExpression && files.size === 0) { ctx.explain.push(`lane ${lane.id}: unsupported workflow expression ${JSON.stringify(lane.matrixExpression)} and no selection manifest; treated as unknown`); return '?'; }
  return files.size ? [...files] : 'all';
}

const STAMP_FILE_CAP = 1024 * 1024;
/** Strict UTF-8 text of `bytes`, BOM kept as content, or null when invalid (two different invalid bytes would otherwise both decode to U+FFFD and compare equal) or over the cap. */
function strictText(bytes: Buffer | null | undefined): string | null {
  if (!bytes || bytes.length > STAMP_FILE_CAP) return null;
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return null; }
}
/** The file's text at the merge base when it is a regular blob there of one of `modes` (null when absent, a symlink or submodule, another mode, unreadable, invalid UTF-8 or over 1 MiB). */
function readAtMergeBase(ctx: PregateContext, rel: string, modes: readonly string[]): string | null {
  const ls = spawnSync('git', ['ls-tree', ctx.mergeBase, '--', rel], { cwd: ctx.repoRoot, encoding: 'utf8', timeout: 60_000, env: ctx.env });
  if (ls.status !== 0 || !modes.some(mode => (ls.stdout ?? '').startsWith(`${mode} blob `))) return null;
  const r = spawnSync('git', ['show', `${ctx.mergeBase}:${rel}`], { cwd: ctx.repoRoot, timeout: 60_000, maxBuffer: STAMP_FILE_CAP + 1, env: ctx.env });
  return r.status === 0 ? strictText(r.stdout as Buffer) : null;
}
/** The working-tree file's text and git mode under the same rules (a regular file only; a symlink or a mode change is not a stamp). */
function readWorkingTree(repoRoot: string, rel: string): { text: string | null; mode: string } {
  try {
    const abs = path.join(repoRoot, rel); const st = fs.lstatSync(abs);
    return { text: st.isFile() && st.size <= STAMP_FILE_CAP ? strictText(fs.readFileSync(abs)) : null, mode: st.mode & 0o111 ? '100755' : '100644' };
  } catch { return { text: null, mode: '100644' }; }
}

/** Tracked files matching a registry entry's output globs. */
function outputsOf(all: readonly string[], globs: readonly string[]): string[] { return all.filter(f => matchesAny(globs, f)); }

/** Whether a touched path or its pre-rename path matches any glob. */
function touchedMatches(t: PregateContext['touched'][number], globs: readonly string[]): boolean {
  return matchesAny(globs, t.path) || (!!t.renamedFrom && matchesAny(globs, t.renamedFrom));
}

const WORKFLOW_FILE = /^\.github\/workflows\/.+\.ya?ml$/i;
const OTHER_EXT = /^\.(?:[cm]?[jt]sx?|gjs|gts|py|rb|go|rs|dart|bats|sh|bash|json|ya?ml|md|txt|map|snap)(?![\w-])/i;
const DIR_SWITCH = /\b(?:cd|pushd|workspace|workspaces)\b|--(?:cwd|prefix|dir|root|filter)(?:=|\s)|(?:^|\s)-[Cw](?:\s|$)/;

function stemOf(file: string): string {
  const base = path.posix.basename(file);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

function matchesFileEnd(after: string, ext: string): boolean {
  if (ext && after.startsWith(ext) && !/^[\w-]/.test(after.slice(ext.length))) return true;
  if (/^[\w-]/.test(after)) return false;
  return !OTHER_EXT.test(after);
}

/**
 * True when `text` mentions `file` (by exact filename, extensionless path, or dotted module name) without pointing at a
 * different extension (`alpha.test.ts` vs deleted `alpha.test.js`), a longer stem (`alpha.test-utils`), or another directory.
 * Normalized paths (`test/./alpha.test.js`) keep the fail-closed suffix/`./`/`../` rules; only a nested `package.json` outside
 * `file`'s tree with no directory-switching command scopes a plain relative path to its own package directory.
 */
function mentionsFile(text: string, file: string, nestedPkgDir?: string): boolean {
  const base = path.posix.basename(file);
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : '';
  const dir = path.posix.dirname(file);
  const parts = text.split(stem);
  const scopeToPkg = nestedPkgDir && nestedPkgDir !== '.' && dir !== nestedPkgDir && !dir.startsWith(`${nestedPkgDir}/`);
  for (let i = 0; i < parts.length - 1; i++) {
    const before = parts[i]!;
    if (!matchesFileEnd(parts[i + 1]!, ext)) continue;
    if (dir !== '.' && before.endsWith(`${dir}/`)) return true;
    const rawQ = /(?:^|[\s'"`=,(\[;:])(\/?(?:[\w.@-]+\/)+)$/.exec(before)?.[1];
    if (!rawQ) return true;
    const normQ = path.posix.normalize(rawQ).replace(/\/$/, '') || '.';
    if (scopeToPkg && !DIR_SWITCH.test(before) && !rawQ.startsWith('/') && !rawQ.startsWith('../')) {
      const joined = path.posix.normalize(path.posix.join(nestedPkgDir, normQ)).replace(/\/$/, '') || '.';
      if (joined !== dir && normQ !== dir) continue;
    }
    if (rawQ.startsWith('./') || rawQ.startsWith('../') || normQ === dir) return true;
    if (normQ.startsWith('/')) {
      if (dir !== '.' && normQ.endsWith(`/${dir}`)) return true;
      continue;
    }
    if (normQ !== '.' && (`/${dir}/`.endsWith(`/${normQ}/`) || `/${normQ}/`.endsWith(`/${dir}/`))) return true;
  }
  return false;
}

function isMakefilePath(rel: string): boolean {
  const base = path.posix.basename(rel).toLowerCase();
  return base === 'makefile' || base === 'gnumakefile' || (base.length > 3 && base.endsWith('.mk'));
}

function isPackageJsonPath(rel: string): boolean {
  return path.posix.basename(rel).toLowerCase() === 'package.json';
}

function makefileExecutableText(text: string): string {
  const out: string[] = [];
  let continued = false;
  for (const line of text.split(/\r?\n/)) {
    if (!continued && /^\s*#/.test(line)) continue;
    const cleaned = !continued && !line.startsWith('\t') ? line.replace(/(?<!\\)#.*$/, '') : line;
    if (cleaned.trim()) out.push(cleaned);
    continued = /\\$/.test(cleaned);
  }
  return out.join('\n');
}

function workflowExecutableText(text: string): string {
  const out: string[] = [];
  let inOn = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    if (/^\S/.test(line)) {
      inOn = /^(?:['"]?on['"]?)\s*:/.test(line);
      if (inOn) continue;
    } else if (inOn) {
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

function packageJsonScriptsMention(text: string, namer: string, file: string, failClosedOnParseError: boolean): boolean {
  let parsed: unknown;
  try { parsed = JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch { return failClosedOnParseError; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const scripts = (parsed as Record<string, unknown>).scripts;
  if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return false;
  const pkgDir = path.posix.dirname(namer);
  const nestedPkgDir = pkgDir === '.' ? undefined : pkgDir;
  return Object.values(scripts).some(v => typeof v === 'string' && mentionsFile(v, file, nestedPkgDir));
}

/**
 * True when a non-Markdown file already matched by `namedBy` is a runner config that invokes `file` directly: a `package.json`
 * whose `scripts` object holds a string value referencing `file` (or an unreadable/malformed `package.json`, failing closed),
 * executable lines of a Makefile (`Makefile`, `makefile`, `GNUmakefile`, `*.mk`), or non-comment/non-`on:` sections of a
 * GitHub Actions workflow under `.github/workflows/`. Non-script `package.json` fields, Makefile comments, and workflow comments
 * or `on:` trigger filters stay under the ordinary namer rule (#3537).
 */
function isRunnerConfigNamer(ctx: PregateContext, namer: string, file: string): boolean {
  const isMake = isMakefilePath(namer);
  const isWorkflow = WORKFLOW_FILE.test(namer);
  const isPkg = isPackageJsonPath(namer);
  if (!isMake && !isWorkflow && !isPkg) return false;
  let text: string;
  try { text = fs.readFileSync(path.join(ctx.repoRoot, namer), 'utf8'); }
  catch { return true; }
  if (isPkg) return packageJsonScriptsMention(text, namer, file, true);
  if (isMake) return mentionsFile(makefileExecutableText(text), file);
  return mentionsFile(workflowExecutableText(text), file);
}

/**
 * A runner config's commands as units: each `package.json` `scripts` string, each workflow list item together with the lines
 * indented past its dash (a step and its `run:` block), or a Makefile's whole executable text, since its variables and
 * prerequisites tie targets together. Null for a `package.json` that does not parse.
 */
function runnerUnits(rel: string, text: string): string[] | null {
  if (isPackageJsonPath(rel)) {
    try {
      const scripts = JSON.parse(text.replace(/^﻿/, '')).scripts;
      return scripts && typeof scripts === 'object' && !Array.isArray(scripts) ? Object.values(scripts).filter((v): v is string => typeof v === 'string') : [];
    } catch { return null; }
  }
  if (isMakefilePath(rel)) return [makefileExecutableText(text)];
  const units: string[] = [];
  let dash = -1;
  for (const line of workflowExecutableText(text).split('\n')) {
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    if (dash >= 0 && indent > dash) { units[units.length - 1] += `\n${line}`; continue; }
    dash = /^\s*-\s/.test(line) ? indent : -1;
    units.push(line);
  }
  return units;
}

/**
 * Each test among `candidates` that a touched runner config's new or changed units name, with that config (#3537): the config's
 * own tests check its format, not the script, target or step that runs a test. A `package.json` that no longer parses counts as
 * changed throughout; a renamed config is compared with its old name at the merge base.
 */
function editedRunnerTests(ctx: PregateContext, candidates: readonly string[]): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const t of ctx.touched) {
    const rel = t.path;
    if (t.status === 'D' || !(isPackageJsonPath(rel) || isMakefilePath(rel) || WORKFLOW_FILE.test(rel))) continue;
    const head = readWorkingTree(ctx.repoRoot, rel).text;
    if (head === null) continue;
    const units = runnerUnits(rel, head);
    const base = new Set(runnerUnits(rel, readAtMergeBase(ctx, t.renamedFrom ?? rel, ['100644', '100755']) ?? '') ?? []);
    const changed = units === null ? head : units.filter(u => !base.has(u)).join('\n');
    if (!changed) continue;
    const pkgDir = isPackageJsonPath(rel) ? path.posix.dirname(rel) : '.';
    for (const test of candidates) if (mentionsFile(changed, test, pkgDir === '.' ? undefined : pkgDir)) out.push([test, rel]);
  }
  return out;
}

/**
 * Tracked files outside Markdown that mention `file`'s name without its final extension anywhere, where the import graph cannot
 * see: a curation list, a durations manifest, a script, a workflow, an extensionless path (`node test/alpha.test`), a dotted
 * module (`tests.test_alpha`), or an escaped or encoded path (`\talpha.test.js`, `test%2Falpha.test.js`). A file whose every mention sits under
 * another directory's path (`packages/b/alpha.test`) does not count, nor does `.gstack/pregate.json` when its only mentions are `dependencies` keys,
 * listed tests beside another test that still exists, or another directory's listed test.
 */
function namedBy(ctx: PregateContext, file: string): string[] {
  const stem = stemOf(file);
  const r = spawnSync('git', ['grep', '--untracked', '-l', '-F', '-e', stem, '--', '.', ...MARKDOWN_EXCLUDE_PATHSPECS], { cwd: ctx.repoRoot, encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024, env: ctx.env });
  if (r.status === 1) return [];
  if (r.status !== 0) return ['(git grep failed)'];
  const dir = path.posix.dirname(file);
  return (r.stdout ?? '').split('\n').filter(Boolean).filter(n => {
    let text: string;
    try { text = fs.readFileSync(path.join(ctx.repoRoot, n), 'utf8'); } catch { return true; }
    if (n === PREGATE_CONFIG_PATH) {
      try {
        const { dependencies: deps, ...rest } = JSON.parse(text);
        if (deps && typeof deps === 'object' && !Array.isArray(deps) && !JSON.stringify(rest).includes(stem)) {
          const own = (t: unknown) => typeof t === 'string' ? t.includes(stem) && (!t.includes('/') || path.posix.normalize(path.posix.dirname(t)) === dir) : JSON.stringify(t ?? null).includes(stem);
          const sibling = (t: unknown) => typeof t === 'string' && !t.includes(stem) && !!fs.statSync(path.join(ctx.repoRoot, t), { throwIfNoEntry: false })?.isFile();
          return Object.values(deps).some(list => Array.isArray(list) ? list.some(own) && !list.some(sibling) : own(list));
        }
      } catch { return true; }
    }
    const pkgDir = isPackageJsonPath(n) ? path.posix.dirname(n) : undefined;
    return mentionsFile(text, file, pkgDir === '.' ? undefined : pkgDir);
  });
}

/**
 * Symlinks in the working tree, tracked or untracked, that still resolve to `file`. Each target is read with lstat and readlink
 * (never followed), or from the plain file git writes for a tracked link where symlinks are off, and resolved against the link's
 * own directory (an absolute one against the repository root), through any other link on the way (a linked directory, a chain).
 * Links the branch removes do not count. `git grep` never reads a link's target, so `namedBy` cannot see them, and each dangles
 * once `file` is gone.
 */
function linkedBy(ctx: PregateContext, gone: ReadonlySet<string>, file: string): string[] {
  const git = (args: string[]) => spawnSync('git', args, { cwd: ctx.repoRoot, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024, env: ctx.env });
  const tracked = git(['ls-files', '-s', '-z']);
  const untracked = git(['ls-files', '-o', '--exclude-standard', '-z']);
  if (tracked.status !== 0 || untracked.status !== 0) return ['(git ls-files failed)'];
  const indexed = new Set(tracked.stdout.split('\0').filter(e => e.startsWith('120000 ')).map(e => e.slice(e.indexOf('\t') + 1)));
  const links = new Map<string, string>();
  for (const link of [...indexed, ...untracked.stdout.split('\0').filter(Boolean)]) {
    if (gone.has(link)) continue;
    const abs = path.join(ctx.repoRoot, link);
    try {
      const st = fs.lstatSync(abs, { throwIfNoEntry: false });
      if (st?.isSymbolicLink()) links.set(link, fs.readlinkSync(abs).split(path.sep).join('/'));
      else if (st?.isFile() && indexed.has(link) && st.size <= 4096) links.set(link, fs.readFileSync(abs, 'utf8'));
    } catch { links.set(link, '(unreadable link)'); }
  }
  const root = ctx.repoRoot.split(path.sep).join('/');
  const resolve = (from: string) => {
    let parts = from.split('/');
    for (let i = 1, hops = 0; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join('/');
      const target = links.get(prefix);
      if (target === undefined) continue;
      if (++hops > 40) return '';
      parts = [...path.posix.normalize(target.startsWith('/') ? path.posix.relative(root, target) : path.posix.join(path.posix.dirname(prefix), target)).split('/'), ...parts.slice(i)];
      i = 0;
    }
    return parts.join('/');
  };
  return [...links.keys()].filter(link => links.get(link) === '(unreadable link)' || resolve(link) === file).sort();
}


/** Test languages whose importers the graph resolves file by file; a Go or Ruby test may define helpers its package still uses. */
const RESOLVED_IMPORTS = /\.(?:[cm]?[jt]sx?|gjs|gts|py|dart)$/;

const shown = (files: readonly string[]) => `${files.slice(0, 8).join(' ')}${files.length > 8 ? ` … +${files.length - 8} more` : ''}`;

const MARKDOWN_PATHSPECS = [':(icase)*.md', ':(icase)*.mdx', ':(icase)*.markdown'] as const;
const MARKDOWN_EXCLUDE_PATHSPECS = [':(exclude,icase)*.md', ':(exclude,icase)*.mdx', ':(exclude,icase)*.markdown'] as const;
const MARKDOWN_EXT = /\.(?:md|mdx|markdown)$/i;
const MARKDOWN_SCAN_CAP = 16 * 1024 * 1024;
const EMPTY_TARGETS: ReadonlySet<string> = new Set();

interface MarkdownLinkCache {
  realRoot?: string;
  specialDocs?: string[] | null;
  symlinks?: string[] | null;
  indexedLinks?: ReadonlySet<string>;
  parsed: Map<string, ReadonlySet<string> | null>;
}

function repoRealRoot(ctx: PregateContext, cache: MarkdownLinkCache): string {
  if (cache.realRoot === undefined) {
    try { cache.realRoot = fs.realpathSync(ctx.repoRoot); }
    catch { cache.realRoot = path.resolve(ctx.repoRoot); }
  }
  return cache.realRoot;
}

function gitGrepMarkdown(ctx: PregateContext, patternArgs: readonly string[]): string[] | null {
  const r = spawnSync('git', ['grep', '--untracked', '-l', '-z', '-F', ...patternArgs, '--', ...MARKDOWN_PATHSPECS], { cwd: ctx.repoRoot, encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024, env: ctx.env });
  if (r.status === 1) return [];
  if (r.status !== 0) return null;
  return (r.stdout ?? '').split('\0').filter(Boolean);
}

/** Tracked or untracked Markdown symlinks whose targets git grep only scans as link-target text, never as file contents. */
function markdownSymlinks(ctx: PregateContext, cache: MarkdownLinkCache): string[] | null {
  if (cache.symlinks !== undefined) return cache.symlinks;
  const tracked = spawnSync('git', ['ls-files', '-s', '-z', '--', ...MARKDOWN_PATHSPECS], { cwd: ctx.repoRoot, encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024, env: ctx.env });
  const untracked = spawnSync('git', ['ls-files', '-o', '--exclude-standard', '-z', '--', ...MARKDOWN_PATHSPECS], { cwd: ctx.repoRoot, encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024, env: ctx.env });
  if (tracked.status !== 0 || untracked.status !== 0) { cache.symlinks = null; return null; }
  const indexed = new Set(tracked.stdout.split('\0').filter(e => e.startsWith('120000 ')).map(e => e.slice(e.indexOf('\t') + 1)).filter(f => MARKDOWN_EXT.test(f)));
  cache.indexedLinks = indexed;
  const out = new Set<string>(indexed);
  for (const f of untracked.stdout.split('\0').filter(Boolean)) {
    if (!MARKDOWN_EXT.test(f)) continue;
    try { if (fs.lstatSync(path.join(ctx.repoRoot, f), { throwIfNoEntry: false })?.isSymbolicLink()) out.add(f); }
    catch { /* skip unreadable untracked path */ }
  }
  cache.symlinks = [...out];
  return cache.symlinks;
}

/** Read a Markdown file or in-repository Markdown symlink (strictly confining symlink targets inside the repo root). */
function readInRepoMarkdown(ctx: PregateContext, doc: string, cache: MarkdownLinkCache): string | null | 'skip' {
  const abs = path.join(ctx.repoRoot, doc);
  let lst: fs.Stats;
  try { lst = fs.lstatSync(abs); }
  catch (err) { return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'skip' : null; }
  let targetPath = abs;
  let st = lst;
  const isIndexedPlainLink = !lst.isSymbolicLink() && lst.isFile() && lst.size <= 4096 && !!cache.indexedLinks?.has(doc);
  if (lst.isSymbolicLink() || isIndexedPlainLink) {
    try {
      const candidate = isIndexedPlainLink
        ? path.resolve(path.dirname(abs), fs.readFileSync(abs, 'utf8').trim())
        : abs;
      const resolved = fs.realpathSync(candidate);
      const root = repoRealRoot(ctx, cache);
      const rel = path.relative(root, resolved);
      if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return 'skip';
      st = fs.statSync(resolved);
      targetPath = resolved;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR' ? 'skip' : null;
    }
  }
  if (!st.isFile()) return 'skip';
  if (st.size > MARKDOWN_SCAN_CAP) return null;
  try { return fs.readFileSync(targetPath, 'utf8'); }
  catch { return null; }
}

function resolveDocTargets(doc: string, text: string): ReadonlySet<string> {
  const resolved = new Set<string>();
  for (const target of extractMarkdownLinkTargets(text)) {
    const p = resolveMarkdownTarget(doc, target);
    if (p) resolved.add(p);
  }
  return resolved;
}

function docLinkTargets(ctx: PregateContext, doc: string, cache: MarkdownLinkCache): ReadonlySet<string> | null {
  if (cache.parsed.has(doc)) return cache.parsed.get(doc)!;
  const text = readInRepoMarkdown(ctx, doc, cache);
  if (text === 'skip') { cache.parsed.set(doc, EMPTY_TARGETS); return EMPTY_TARGETS; }
  if (text === null) { cache.parsed.set(doc, null); return null; }
  try {
    const resolved = resolveDocTargets(doc, text);
    cache.parsed.set(doc, resolved);
    return resolved;
  } catch {
    cache.parsed.set(doc, null);
    return null;
  }
}

function specialMarkdownDocs(ctx: PregateContext, cache: MarkdownLinkCache): string[] | null {
  if (cache.specialDocs !== undefined) return cache.specialDocs;
  const raw = gitGrepMarkdown(ctx, ['-e', '%', '-e', '\\', '-e', '&']);
  if (raw === null) { cache.specialDocs = null; return null; }
  const kept: string[] = [];
  for (const doc of raw) {
    const text = readInRepoMarkdown(ctx, doc, cache);
    if (text === 'skip') continue;
    if (text === null) { cache.parsed.set(doc, null); kept.push(doc); continue; }
    if (!hasSpecialLinkSite(text)) continue;
    try {
      cache.parsed.set(doc, resolveDocTargets(doc, text));
      kept.push(doc);
    } catch {
      cache.parsed.set(doc, null);
      kept.push(doc);
    }
  }
  cache.specialDocs = kept;
  return kept;
}

/**
 * Markdown files whose rendered links resolve to `file` (#3538). Only an explicit rendered link counts (inline link, reference
 * definition, or HTML tag `href`/`src`), never a bare mention, code span/block, HTML comment, or external URL, so CHANGELOG-style
 * mentions stay free. Targets resolve relative to the doc's directory (or the repository root for a leading `/`), strip
 * source-line suffixes (`:42`, `:10-20`) via `lib/doc-links.ts`, and reject paths that escape the repository root.
 */
function markdownLinkers(ctx: PregateContext, file: string, cache: MarkdownLinkCache): string[] {
  const stem = stemOf(file);
  const byStem = gitGrepMarkdown(ctx, ['-e', stem]);
  if (byStem === null) return ['(git grep failed)'];
  const special = specialMarkdownDocs(ctx, cache);
  if (special === null) return ['(git grep failed)'];
  const symlinks = markdownSymlinks(ctx, cache);
  if (symlinks === null) return ['(git grep failed)'];
  return [...new Set([...byStem, ...special, ...symlinks])].filter(doc => {
    const targets = docLinkTargets(ctx, doc, cache);
    return targets === null || targets.has(file);
  });
}

/**
 * The tests of the remaining files that name a removed test, and why it is refused when one of them has no test or is a runner
 * config (`package.json` `scripts`, Makefile / `*.mk`, `.github/workflows/*.yml`). A non-Markdown namer (a curation list, a
 * durations manifest) needs a test; a runner config always refuses because its own tests do not execute that script, target or
 * step (#3537). A Markdown file that links to it adds the tests that read that doc (such as a link checker) and needs none, since
 * an unchecked doc only leaves a dead link.
 */
function namerCoverage(ctx: PregateContext, graph: Graph, gone: ReadonlySet<string>, file: string, mdCache: MarkdownLinkCache, pkgManifests: readonly string[]): { suite: string[]; refused?: string } {
  const suite = new Set<string>();
  const runnerConfigs: string[] = [];
  const uncovered: string[] = [];
  const seen = new Set<string>();
  for (const n of namedBy(ctx, file).filter(f => !gone.has(f))) {
    seen.add(n);
    if (n === '(git grep failed)') {
      uncovered.push(n);
      continue;
    }
    const m = testsFor(graph, n, ctx.config.dependencies);
    for (const t of m.tests) suite.add(t);
    if (isRunnerConfigNamer(ctx, n, file)) runnerConfigs.push(n);
    else if (!m.tests.length && !m.declaredNone) uncovered.push(n);
  }
  for (const pkg of pkgManifests) {
    if (seen.has(pkg) || gone.has(pkg)) continue;
    let text: string;
    try { text = fs.readFileSync(path.join(ctx.repoRoot, pkg), 'utf8'); } catch { continue; }
    if (!text.includes('\\u')) continue;
    if (!packageJsonScriptsMention(text, pkg, file, false)) continue;
    for (const t of testsFor(graph, pkg, ctx.config.dependencies).tests) suite.add(t);
    runnerConfigs.push(pkg);
  }
  for (const doc of markdownLinkers(ctx, file, mdCache).filter(f => !gone.has(f))) {
    if (doc === '(git grep failed)') {
      if (!uncovered.includes(doc)) uncovered.push(doc);
      continue;
    }
    for (const t of testsFor(graph, doc, ctx.config.dependencies).tests) suite.add(t);
  }
  runnerConfigs.sort();
  uncovered.sort();
  const reasons = [
    runnerConfigs.length ? `still named by ${shown(runnerConfigs)}, ${runnerConfigs.length === 1 ? 'a runner config' : 'runner configs'}` : '',
    uncovered.length ? `still named by ${shown(uncovered)}, which no test covers` : '',
  ].filter(Boolean);
  return { suite: [...suite].sort(), ...(reasons.length ? { refused: `removed, but ${reasons.join('; ')}` } : {}) };
}

/**
 * Why a removed test no remaining test selects owes no lane, and the tests it selects, or `refused` when it must fail closed as
 * no lane. Only a removed JS, TS, Python, Dart or bats test is waived; any other removed path, a renamed source's old name
 * included, owes what an edit owes. Nothing is waived while a remaining file imports it, directly or through a directory
 * reference. A removed test runs the tests of every remaining non-Markdown file that names its basename (a curation list, a
 * durations manifest), and is refused when such a file has no test; a Markdown file that links to it adds the tests that read
 * that doc. A test renamed to a test then defers to its new name. A
 * deleted test, or one renamed to a non-test path, also runs the tests that directly exercise the files it exercised and names
 * those left with no test.
 */
function removedPath(ctx: PregateContext, graph: Graph, gone: ReadonlySet<string>, file: string, mdCache: MarkdownLinkCache, pkgManifests: readonly string[]): { removed: Removed; suite: string[] } | { refused: string; suite?: string[] } {
  if (!isTestFile(file)) return { refused: 'removed, but only a removed test is waived; any other removal owes what an edit owes' };
  if (!RESOLVED_IMPORTS.test(file) && !file.endsWith('.bats')) return { refused: 'removed, but a Go or Ruby test may define helpers its package still uses, which the graph cannot see' };
  const edges = [...graph.reverse].filter(([k]) => k === file || (k.endsWith('/**') && file.startsWith(k.slice(0, -2)))).flatMap(([, list]) => list);
  const importers = [...new Set(edges.map(e => e.from))].filter(f => !gone.has(f)).sort();
  if (importers.length) return { refused: `removed, but still imported by ${shown(importers)}` };
  const links = linkedBy(ctx, gone, file);
  if (links.length) return { refused: `removed, but a symlink still points at it: ${shown(links)}` };
  const { suite: namerSuite, refused } = namerCoverage(ctx, graph, gone, file, mdCache, pkgManifests);
  if (refused) return { refused, suite: namerSuite };
  const namerNote = namerSuite.length ? `files naming it run: ${shown(namerSuite)}` : '';
  const renamedTo = ctx.touched.find(t => t.renamedFrom === file)?.path;
  if (renamedTo && isTestFile(renamedTo)) return { removed: { file, note: [`old name of ${renamedTo}`, namerNote].filter(Boolean).join('; '), lostCoverage: [] }, suite: namerSuite };
  const subjects = graph.goneSubjects?.get(file);
  if (!subjects) return { refused: 'removed test whose merge-base text could not be read (not a regular file there, invalid UTF-8 or over 1 MiB)', suite: namerSuite };
  if (!subjects.length) return { removed: { file, note: ['it exercised no file still in the tree', namerNote].filter(Boolean).join('; '), lostCoverage: [] }, suite: namerSuite };
  const suite = new Set<string>();
  const lostCoverage: string[] = [];
  for (const subject of subjects) {
    const m = testsFor(graph, subject, ctx.config.dependencies);
    for (const e of graph.reverse.get(subject) ?? []) if (graph.tests.has(e.from)) suite.add(e.from);
    if (!m.tests.length && !m.declaredNone) lostCoverage.push(subject);
  }
  const notes = [
    suite.size ? `owning suite runs: ${shown([...suite].sort())}` : '',
    lostCoverage.length ? `coverage removed: ${lostCoverage.join(' ')} ${lostCoverage.length === 1 ? 'has' : 'have'} no remaining test` : '',
    namerNote,
  ].filter(Boolean);
  return { removed: { file, note: notes.join('; ') || 'its files keep indirect or declared coverage', lostCoverage }, suite: [...new Set([...suite, ...namerSuite])] };
}

export function selectLanes(ctx: PregateContext): Selection {
  const touched = ctx.touched;
  const gone = touched.flatMap(t => [t.status === 'D' ? t.path : null, t.renamedFrom ?? null]).filter((p): p is string => !!p);
  const goneSources = new Map<string, string>();
  for (const t of touched) {
    const removedTest = t.status === 'D' && isTestFile(t.path) ? t.path : t.renamedFrom && isTestFile(t.renamedFrom) && !isTestFile(t.path) ? t.renamedFrom : null;
    if (!removedTest) continue;
    const text = readAtMergeBase(ctx, removedTest, ['100644', '100755']);
    if (text !== null) goneSources.set(removedTest, text);
  }
  const graph: Graph = buildGraph(ctx.repoRoot, { declarations: ctx.config.dependencies, extraFiles: gone, goneSources });
  const goneSet = new Set(gone);
  const mdCache: MarkdownLinkCache = { parsed: new Map() };
  const all = listRepoFiles(ctx.repoRoot);
  const pkgManifests = all.filter(f => !goneSet.has(f) && isPackageJsonPath(f));
  const provenance: string[] = [];
  const tests = new Set<string>();
  const noLane: string[] = [];
  const removed: Removed[] = [];
  const emptyLane: string[] = [];
  const inert: string[] = [];
  const stampOnly: string[] = [];
  const seeds = new Map<string, string>();
  const touchedByPath = new Map(touched.map(t => [t.path, t]));
  const waive = (file: string, r: { removed: Removed; suite: string[] }) => {
    removed.push(r.removed);
    for (const t of r.suite) tests.add(t);
    provenance.push(`${file}: removed (no lane owed) — ${r.removed.note}`);
  };
  const checkCoveredRemovedTest = (file: string): boolean => {
    if (!goneSet.has(file) || !isTestFile(file)) return false;
    const namers = namerCoverage(ctx, graph, goneSet, file, mdCache, pkgManifests);
    for (const t of namers.suite) tests.add(t);
    const links = linkedBy(ctx, goneSet, file);
    if (links.length) { noLane.push(file); provenance.push(`${file}: removed, but a symlink still points at it: ${shown(links)}; no lane until declared`); return true; }
    if (namers.refused) { noLane.push(file); provenance.push(`${file}: ${namers.refused}; no lane until declared`); return true; }
    if (namers.suite.length) provenance.push(`${file}: files naming it run: ${shown(namers.suite)}`);
    return false;
  };
  for (const t of touched) { seeds.set(t.path, t.status === 'D' ? 'deleted' : 'touched'); if (t.renamedFrom) seeds.set(t.renamedFrom, `renamed to ${t.path}`); }
  for (const e of ctx.registry.entries) {
    if (!touched.some(t => touchedMatches(t, e.inputs) || touchedMatches(t, e.outputs))) continue;
    for (const out of outputsOf(all, e.outputs)) if (!seeds.has(out)) seeds.set(out, `generated by ${e.id}`);
  }
  for (const [file, why] of seeds) {
    const m = testsFor(graph, file, ctx.config.dependencies);
    for (const t of m.tests) tests.add(t);
    provenance.push(...m.provenance.map(p => `${p} [${why}]`));
    if (m.tests.length) checkCoveredRemovedTest(file);
    if (m.tests.length || why.startsWith('generated')) continue;
    // An explicit `[]` already cleared the file. A removed test still runs its owning suite and any covered namers; label the rest docs/no-tests only when it is that class.
    if (m.declaredNone) {
      const r = gone.includes(file) ? removedPath(ctx, graph, goneSet, file, mdCache, pkgManifests) : null;
      if (r && 'removed' in r) { waive(file, r); continue; }
      if (r) {
        const suite = r.suite ?? (isTestFile(file) ? namerCoverage(ctx, graph, goneSet, file, mdCache, pkgManifests).suite : []);
        for (const t of suite) tests.add(t);
        if (suite.length) provenance.push(`${file}: files naming it run: ${shown(suite)}`);
        provenance.push(`${file}: ${r.refused}; cleared by its [] declaration`);
      }
      if (isDocsEmptyLane(file, ctx.config.empty_lanes ?? [])) emptyLane.push(file);
      continue;
    }
    // A renamed file keeps the lane its old name had: those tests run (and fail loudly if they still import the old path).
    const renamedFrom = touched.find(t => t.path === file && t.renamedFrom)?.renamedFrom;
    if (renamedFrom && testsFor(graph, renamedFrom, ctx.config.dependencies).tests.length) { provenance.push(`${file}: lane via its old name ${renamedFrom}`); continue; }
    // A registry input with a regen command is verified by the `regen` check (its outputs are compared fresh).
    const generator = ctx.registry.entries.find(e => e.command && matchesAny(e.inputs, file));
    if (generator) { if (!checkCoveredRemovedTest(file)) provenance.push(`${file}: covered by regen ${generator.id} (registry input)`); continue; }
    // The pin files are validated by pregate itself (validateConfig / validateRegistry) on every run.
    if (file === PREGATE_CONFIG_PATH || file === GENERATED_PATH || file === ALWAYS_RUN_PATH) { provenance.push(`${file}: pin file validated by pregate`); continue; }
    // Reached only when testsFor mapped nothing, so a Markdown file a test reads never lands here.
    if (isDocsEmptyLane(file, ctx.config.empty_lanes ?? [])) {
      emptyLane.push(file);
      provenance.push(`${file}: docs/no-tests (empty lane)`);
      continue;
    }
    if (isInertNoTests(file)) {
      inert.push(file);
      provenance.push(`${file}: no-tests (asset or tool config no runner loads)`);
      continue;
    }
    // A release manifest the branch only re-stamped: nothing a test could observe changed, so no lane is owed (gbrain #7625). Never under a test, fixture, golden or pin tree: a test may compare against that JSON by a path the graph cannot see.
    const entry = touchedByPath.get(file);
    if (entry && entry.status === 'M' && !entry.renamedFrom && stampFileKind(file) && !isProtectedTree(file)) {
      const after = readWorkingTree(ctx.repoRoot, file);
      const verdict = versionStampOnly(file, after.text === null ? null : readAtMergeBase(ctx, file, [after.mode]), after.text);
      if (verdict.stampOnly) {
        stampOnly.push(file);
        provenance.push(`${file}: version-stamp-only against ${ctx.mergeBase.slice(0, 12)} (${verdict.changed.join('; ')}); no lane needed`);
        continue;
      }
      provenance.push(`${file}: not version-stamp-only (${verdict.reason})`);
    }
    if (gone.includes(file)) {
      const r = removedPath(ctx, graph, goneSet, file, mdCache, pkgManifests);
      if ('removed' in r) { waive(file, r); continue; }
      provenance.push(`${file}: ${r.refused}; no lane until declared`);
    }
    noLane.push(file);
  }
  for (const [test, config] of editedRunnerTests(ctx, [...graph.tests].filter(t => !goneSet.has(t)))) {
    if (!tests.has(test)) { tests.add(test); provenance.push(`${test} (run by an edited script, target or step in ${config})`); }
  }
  const alwaysRun = new Set<string>();
  if (tests.size || noLane.length || seeds.has(ALWAYS_RUN_PATH)) {
    const always = alwaysRunTests(ctx.repoRoot, [...graph.tests].filter(t => !goneSet.has(t)), readAtMergeBase(ctx, ALWAYS_RUN_PATH, ['100644', '100755']));
    for (const t of always.tests) alwaysRun.add(t);
    for (const t of always.tests) if (!tests.has(t)) { tests.add(t); provenance.push(`${t} (always_run, ${always.baseOnly.includes(t) ? 'merge base ' : ''}${ALWAYS_RUN_PATH})`); }
    for (const glob of always.unmatched) provenance.push(`${ALWAYS_RUN_PATH}: ${glob} matches no test file`);
  }
  const laneSets: Record<string, string[] | '?'> = {};
  const local = new Set<string>();
  const remote: RemoteObligation[] = [];
  const tiers = new Set<string>();
  const selected = [...tests].sort();
  const skip = localSkipTiers(ctx, [...graph.tests].filter(t => !goneSet.has(t)), provenance);
  const declaredTier: DeclaredTier[] = [...(ctx.headBootstrap ? [] : Object.entries(ctx.config.dependencies ?? {}).filter(([glob, list]) => list.length === 0 && TEST_SUBTREE.test(glob) && /\/\*\*?$/.test(glob)).map(([glob]) => ({ glob, source: 'dependencies' as const, tests: [] as string[] }))), ...skip.tiers];
  const tierOf = (t: string) => alwaysRun.has(t) ? undefined : declaredTier.find(d => matchesAny([d.glob], t) && (d.source === 'dependencies' || skip.isSpec(t)));
  let anyLocalAll = false;
  for (const lane of ctx.lanes.filter(l => l.runsTests && !l.manual)) {
    const set = laneFileSet(ctx, lane);
    if (set !== 'all') laneSets[lane.id] = set;
    const inLane = set === 'all' ? selected : set === '?' ? selected : selected.filter(t => set.includes(t));
    if (lane.tier === 'platform' && ctx.config.local.includes(lane.id)) ctx.explain.push(`lane ${lane.id}: ${lane.platform} lane satisfied locally (pregate.json local)`);
    else if (lane.tier === 'platform') {
      if (inLane.length) remote.push({ lane: lane.id, platform: lane.platform, workflow: lane.workflow, job: lane.job, tests: inLane, receipt: null });
      continue;
    }
    if (set === 'all') anyLocalAll = true;
    if (inLane.some(t => !tierOf(t))) tiers.add(lane.tier === 'platform' ? 'unit' : lane.tier);
    for (const t of inLane) local.add(t);
  }
  if (anyLocalAll || ctx.lanes.filter(l => l.runsTests && !l.manual && l.tier !== 'platform').length === 0) for (const t of selected) local.add(t);
  for (const t of selected) if (!local.has(t) && !remote.some(r => r.tests.includes(t))) local.add(t);
  const gateTests = [...local].sort();
  for (const t of gateTests) {
    const tier = tierOf(t);
    if (!tier) continue;
    tier.tests.push(t);
    local.delete(t);
    provenance.push(tier.source === 'local_skip' ? `${t}: not run in the local lane; ${tier.glob} is listed in local_skip in ${ctx.configLabel} (a Playwright spec, its own tier)` : `${t}: not run in the local lane; ${tier.glob} is declared [] in ${PREGATE_CONFIG_PATH} (its own tier)`);
  }
  const kept = skip.tiers.length ? [...local].filter(t => !alwaysRun.has(t)) : [];
  const localSkipKept = skip.tiers.map(d => ({ glob: d.glob, tests: kept.filter(t => matchesAny([d.glob], t)) })).filter(k => k.tests.length);
  if (local.size && tiers.size === 0) tiers.add('unit');
  return { noLane: noLane.sort(), removed: removed.sort((a, b) => a.file.localeCompare(b.file)), emptyLane: emptyLane.sort(), inert: inert.sort(), stampOnly: stampOnly.sort(), declaredTier: declaredTier.filter(d => d.tests.length), localSkipKept, tests: selected, localTests: [...local].sort(), gateTests, remote, tiersRan: [...tiers].sort(), laneSets, provenance };
}

export function isTest(file: string): boolean { return isTestFile(file); }
