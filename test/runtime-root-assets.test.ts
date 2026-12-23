/**
 * Every file a generated skill reads through $GSTACK_ROOT exists in the
 * runtime root setup builds for that host (#1077 residue, fix wave C2).
 *
 * Env-var hosts reach gstack only through their runtime root
 * (~/.codex/skills/gstack, ~/.factory/skills/gstack, ...). The roots carried
 * bin/, lib/ and the compiled tools, but not the files the shared preamble and
 * several skills read on demand: the jargon list and question registry, the
 * AskUserQuestion split and CJK docs, the DX Hall of Fame, the test-value bar,
 * VERSION, design-html's vendored pretext.js and plan-design-review/SKILL.md.
 * Those reads failed silently on every non-Claude host.
 *
 * This test renders every host, builds each runtime root with setup's own
 * shell functions, then checks every $GSTACK_ROOT/<path> literal in that
 * host's render (prose and fences) against the staged root on disk.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import { isBuiltin } from 'module';
import * as os from 'os';
import * as path from 'path';
import { HOST_CONFIG_MAP } from '../hosts';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { runGeneration } from '../scripts/gen-skill-docs';

const ROOT = path.resolve(import.meta.dir, '..');
const SETUP_SRC = fs.readFileSync(path.join(ROOT, 'setup'), 'utf-8');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-root-assets-'));
const renderDir = path.join(tmp, 'render');
const src = path.join(tmp, 'gstack');

// Host -> the setup function that builds its global runtime root. Kiro builds
// its root inline in the Kiro arm and is covered by a source assertion below.
const ROOT_BUILDERS: Record<string, string> = {
  codex: 'create_codex_runtime_root',
  factory: 'create_factory_runtime_root',
  opencode: 'create_opencode_runtime_root',
  cursor: 'create_cursor_runtime_root',
  copilot: 'create_copilot_runtime_root',
  agy: 'create_agy_runtime_root',
  gemini: 'create_gemini_runtime_root',
};

// Deferred, with the reason recorded in TODOS.md: /ship's measure loop runs
// scripts/ship-measure.ts, which imports gstack's test helpers and eval
// harness; a runtime root would need the whole development tree.
// gstack-model-benchmark (/benchmark-models) and the merge queue's
// gstack-ship-queue are deferred the same way: both import that tree.
const DEFERRED = new Set(['scripts/ship-measure.ts', 'bin/gstack-model-benchmark', 'bin/gstack-ship-queue']);

// Compiled outputs: the stub source carries placeholder binaries, so a fresh
// checkout without a build still exercises the links to them.
const BUILT = ['browse/dist/browse', 'browse/dist/find-browse', 'design/dist/design', 'make-pdf/dist/pdf'];
// Compiled into bin/, which every root links whole: checked through that link.
const BUILT_IN_BIN = new Set(['bin/gstack-global-discover']);

function extractFunction(name: string): string {
  const start = SETUP_SRC.indexOf(`\n${name}() {`);
  const end = SETUP_SRC.indexOf('\n}\n', start);
  if (start < 0 || end < 0) throw new Error(`Could not locate ${name}() in setup`);
  return SETUP_SRC.slice(start + 1, end + 2);
}

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
}

/** Every $GSTACK_ROOT/<path> literal in a host's rendered skills. */
function referencedPaths(host: string): Set<string> {
  const out = new Set<string>();
  for (const file of walk(path.join(renderDir, HOST_CONFIG_MAP[host]!.hostSubdir, 'skills'))) {
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/\$\{?GSTACK_ROOT\}?\/([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)/g)) {
      out.add(m[1]!.replace(/\.+$/, ''));
    }
  }
  return out;
}

// A source tree that links every tracked top-level entry of this checkout,
// with stub compiled binaries and each host's render in its usual place.
function makeSource(): void {
  fs.mkdirSync(src, { recursive: true });
  const built = new Set(BUILT.map(rel => rel.split('/')[0]!));
  for (const name of fs.readdirSync(ROOT)) {
    if (name.startsWith('.') || name === 'node_modules') continue;
    if (!built.has(name)) { fs.symlinkSync(path.join(ROOT, name), path.join(src, name)); continue; }
    fs.mkdirSync(path.join(src, name));
    for (const child of fs.readdirSync(path.join(ROOT, name))) {
      if (child !== 'dist') fs.symlinkSync(path.join(ROOT, name, child), path.join(src, name, child));
    }
  }
  for (const rel of BUILT) {
    fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
    fs.writeFileSync(path.join(src, rel), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  for (const host of Object.keys(ROOT_BUILDERS)) {
    const sub = HOST_CONFIG_MAP[host]!.hostSubdir;
    fs.symlinkSync(path.join(renderDir, sub), path.join(src, sub));
  }
}

// windows: setup's IS_WINDOWS=1 arm, where bin/, lib/ and the runtime dists
// are real copies instead of links, so a module they import resolves only if
// setup copied it beside them. It copies from the checkout itself, because
// cp -R copies the stub source's top-level links as links.
function buildRoot(host: string, windows = false): { root: string; stderr: string; status: number | null } {
  const root = path.join(tmp, windows ? 'home-windows' : 'home', host, 'skills', 'gstack');
  fs.mkdirSync(path.dirname(root), { recursive: true });
  const functions = ['_link_or_copy', '_link_runtime_dists', '_copy_runtime_skill_refs', '_link_codex_skill_refs', '_copy_skill_md',
    '_sidecar_root_user_owned', '_gstack_generated_header', ROOT_BUILDERS[host]!]
    .filter(name => SETUP_SRC.includes(`\n${name}() {`)).map(extractFunction).join('\n');
  const r = spawnSync('bash', ['-c', `set -e\nIS_WINDOWS=${windows ? 1 : 0}\n${functions}\n${ROOT_BUILDERS[host]} "${windows ? ROOT : src}" "${root}"`],
    { encoding: 'utf8', timeout: 30_000, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: path.join(tmp, 'home') } });
  return { root, stderr: r.stderr, status: r.status };
}

const transpiler = new Bun.Transpiler({ loader: 'ts' });
function isBunSource(file: string): boolean {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
  return /\.(ts|js|mjs)$/.test(file) || (!path.extname(file) && /^#!.*\bbun\b/.test(fs.readFileSync(file, 'utf8')));
}

/**
 * Static imports reachable from the code a host's skills run that do not
 * resolve inside its runtime root. Paths resolve from where the root holds
 * each file, never through its links, which is how a copied root loads them.
 */
function importsOutsideRoot(host: string, root: string): string[] {
  const queue = [...referencedPaths(host)].filter(rel => !DEFERRED.has(rel)).map(rel => path.join(root, rel)).filter(isBunSource);
  const seen = new Set<string>();
  const outside = new Set<string>();
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const { path: spec, kind } of transpiler.scanImports(fs.readFileSync(file, 'utf8').replace(/^#!.*/, ''))) {
      if (kind !== 'import-statement' || !spec.startsWith('.')) continue;
      const target = path.resolve(path.dirname(file), spec);
      const found = [target, target.replace(/\.js$/, '.ts'), `${target}.ts`, `${target}.js`, path.join(target, 'index.ts')]
        .find(c => c.startsWith(root + path.sep) && fs.existsSync(c) && fs.statSync(c).isFile());
      if (!found) outside.add(`${path.relative(root, file)} -> ${path.relative(root, target)}`);
      else if (isBunSource(found)) queue.push(found);
    }
  }
  return [...outside].sort();
}

beforeAll(async () => {
  const result = await runGeneration({ host: 'all', outputRoot: renderDir });
  if (result.exitCode !== 0) throw new Error(result.diagnostics.filter(d => d.kind === 'error').map(d => d.message).join('\n'));
  makeSource();
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe.skipIf(process.platform === 'win32')('runtime roots carry every $GSTACK_ROOT file their skills read', () => {
  test('the extractor finds the known read-on-demand files in the Codex render', () => {
    const paths = referencedPaths('codex');
    // Lean hot-path preamble points to references/preamble-full.md (which holds the
    // on-demand jargon/question-registry/AUQ-split refs); skill-level refs stay in SKILL.md.
    for (const rel of ['references/preamble-full.md', 'plan-devex-review/dx-hall-of-fame.md']) {
      expect(paths.has(rel), rel).toBe(true);
    }
    const fullRef = fs.readFileSync(path.join(ROOT, 'references', 'preamble-full.md'), 'utf-8');
    for (const rel of ['scripts/jargon-list.json', 'scripts/question-registry.ts', 'docs/askuserquestion-split.md']) {
      expect(fullRef, rel).toContain(rel);
    }
  });

  for (const host of Object.keys(ROOT_BUILDERS)) {
    test(`${host}: every referenced path exists in the staged runtime root`, () => {
      const { root, stderr, status } = buildRoot(host);
      expect(stderr).toBe('');
      expect(status).toBe(0);
      const missing = [...referencedPaths(host)]
        .filter(rel => !DEFERRED.has(rel) && !BUILT_IN_BIN.has(rel) && !fs.existsSync(path.join(root, rel))).sort();
      expect(missing).toEqual([]);
      // Each one is the same kind of entry as in the source: a file stays a file.
      const wrongKind = [...referencedPaths(host)].filter(rel => fs.existsSync(path.join(root, rel)) && fs.existsSync(path.join(ROOT, rel))
        && fs.statSync(path.join(root, rel)).isFile() !== fs.statSync(path.join(ROOT, rel)).isFile());
      expect(wrongKind).toEqual([]);
      expect(fs.realpathSync(path.join(root, 'bin'))).toBe(fs.realpathSync(path.join(ROOT, 'bin')));
    });
  }

  for (const host of Object.keys(ROOT_BUILDERS)) {
    test(`${host}: every module the skills' commands import is inside the runtime root`, () => {
      const { root, status } = buildRoot(host);
      expect(status).toBe(0);
      expect(importsOutsideRoot(host, root)).toEqual([]);
    });
  }

  test('the review planner starts from a copied (Windows) runtime root', () => {
    const { root, stderr, status } = buildRoot('codex', true);
    expect(stderr).toBe('');
    expect(status).toBe(0);
    expect(fs.lstatSync(path.join(root, 'bin')).isSymbolicLink()).toBe(false);
    const r = spawnSync(process.execPath, [...bunIsolationArgs(), path.join(root, 'bin', 'gstack-review-plan'), '--help'],
      { cwd: tmp, encoding: 'utf8', timeout: 30_000, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: path.join(tmp, 'home-windows') } });
    expect(r.stderr).not.toContain('Cannot find module');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('--post-review');
  });

  // Value: protects=every package gstack's programs import is inside a copied
  //   runtime root; fails_when=setup stops copying one, or a program imports a
  //   package setup does not copy; why_new=the walk above follows relative
  //   imports only (lib/diagram-render builds from its own package.json, in the
  //   checkout); seam=none; no_claim=native Windows.
  test('a copied (Windows) runtime root carries the packages its programs import', () => {
    const { root, stderr, status } = buildRoot('codex', true);
    expect(stderr).toBe('');
    expect(status).toBe(0);
    const programs = [...walk(path.join(root, 'bin')), ...walk(path.join(root, 'lib')), ...walk(path.join(root, 'hosts'))]
      .filter(file => isBunSource(file) && !file.includes('/lib/diagram-render/'));
    const packages = new Set<string>(['@anthropic-ai/sdk']);
    for (const file of programs) {
      for (const { path: spec } of transpiler.scanImports(fs.readFileSync(file, 'utf8').replace(/^#!.*/, ''))) {
        if (!/^(\.|\/|node:|bun(:|$))/.test(spec) && !isBuiltin(spec)) packages.add(spec);
      }
    }
    expect(packages).toContain('@babel/parser');
    // Only gstack-motion-capture loads playwright, after it has refused Windows;
    // with playwright in the copy, browse would run the copy's own server.
    packages.delete('playwright');
    expect(fs.existsSync(path.join(root, 'node_modules', 'playwright'))).toBe(false);
    for (const name of packages) {
      const r = spawnSync(process.execPath, [...bunIsolationArgs(), '--no-install', '-e', `await import(${JSON.stringify(name)})`],
        { cwd: path.join(root, 'lib'), encoding: 'utf8', timeout: 30_000, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: path.join(tmp, 'home-windows') } });
      expect(`${name}: ${r.stderr}`).toBe(`${name}: `);
      expect(r.status).toBe(0);
    }
  });

  // Value: protects=the question helper's --check and --signal-keys start from a
  //   runtime root, linked or copied; fails_when=setup's asset list drops
  //   scripts/one-way-doors.ts or scripts/psychographic-signals.ts;
  //   why_new=the helper imports them inside a bash-quoted bun -e, which the
  //   static import walk above cannot see; seam=none; no_claim=native Windows.
  for (const windows of [false, true]) {
    test(`the question helper's checks start from a ${windows ? 'copied (Windows)' : 'linked'} runtime root`, () => {
      const { root, stderr, status } = buildRoot('codex', windows);
      expect(stderr).toBe('');
      expect(status).toBe(0);
      const home = path.join(tmp, windows ? 'home-windows' : 'home');
      for (const [args, expected] of [[['--check', 'land-and-deploy-merge'], 'ASK_NORMALLY'], [['--signal-keys'], 'scope-appetite']] as const) {
        const r = spawnSync('bash', [path.join(root, 'bin', 'gstack-question-preference'), ...args], {
          cwd: tmp, encoding: 'utf8', timeout: 30_000,
          env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, GSTACK_STATE_ROOT: path.join(home, 'question-state') },
        });
        expect(r.stderr).not.toContain('Cannot find module');
        expect(r.status, r.stdout + r.stderr).toBe(0);
        expect(r.stdout).toContain(expected);
      }
    });
  }

  test('a runtime root never gains a whole skill directory beside the rendered copies', () => {
    const { root } = buildRoot('codex');
    for (const dir of ['plan-design-review', 'office-hours', 'document-release']) {
      expect(fs.readdirSync(path.join(root, dir))).toEqual(['SKILL.md']);
      // A link on Codex, which skips a symlinked SKILL.md: a real copy would list the skill twice (GST-3161).
      expect(fs.lstatSync(path.join(root, dir, 'SKILL.md')).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(root, dir, 'SKILL.md'), 'utf8')).toContain('$GSTACK_ROOT');
    }
    expect(fs.existsSync(path.join(root, 'design-html', 'SKILL.md'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'plan-devex-review', 'SKILL.md'))).toBe(false);
  });

  test('the Kiro arm uses the same shared asset helpers as every other root', () => {
    const arm = SETUP_SRC.slice(SETUP_SRC.indexOf('# 6. Install for Kiro CLI'), SETUP_SRC.indexOf('# 6b. Install for Factory Droid'));
    expect(arm.includes('_link_runtime_dists "$SOURCE_GSTACK_DIR" "$KIRO_GSTACK"')).toBe(true);
    expect(arm.includes('_copy_runtime_skill_refs "$KIRO_DIR" "$KIRO_GSTACK"')).toBe(true);
  });
});
