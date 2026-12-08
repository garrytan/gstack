import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { parseEdgesCmdFlag, parseEdgesJsonl } from '../lib/port/edges-cmd';
import { cutChunks, indentUnit, lineStates, scrubNoise, statementChunks } from '../lib/port/text-cut';
import { splitIntoHunks } from '../lib/port/verify-hunks';
import { failsInVerifyScope } from '../lib/port/verify-items';
import { blameCulprit } from '../lib/port/verify-read';
import { projectExactEdges, type Atom, type AtomFile } from '../lib/port/verify-atoms';
import { spawnSync } from '../lib/spawn-sync';

const ROOT = path.resolve(import.meta.dir, '..');
const PORT_BIN = path.join(ROOT, 'bin', 'gstack-port');
const TSC_JS = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
const BUN = process.execPath;
setDefaultTimeout(240_000);

const tempDirs: string[] = [];

function makeTempDir(prefix = 'gstack-port-edges-'): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
});

const GIT_ID = {
  GIT_AUTHOR_NAME: 'Port Test',
  GIT_AUTHOR_EMAIL: 'port-test@example.com',
  GIT_COMMITTER_NAME: 'Port Test',
  GIT_COMMITTER_EMAIL: 'port-test@example.com',
  GIT_TERMINAL_PROMPT: '0',
};

function git(cwd: string, args: string[], input?: string): string {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, ...GIT_ID },
    ...(input === undefined ? {} : { input }),
  });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + r.stderr);
  return r.stdout.trim();
}

function write(repo: string, rel: string, content: string): void {
  const full = path.join(repo, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function commitAll(repo: string, msg: string): string {
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', msg]);
  return git(repo, ['rev-parse', 'HEAD']);
}

interface PlanSlice {
  id: string;
  files: string[];
  deleted_files: string[];
  file_parts?: Array<{ path: string; part_id: string; part_index: number; total_parts: number; lines: number; patch: string }>;
  cut_commands: string[];
  source_lines: number;
  excluded_lines: number;
  verification: string;
  ready_to_cut?: boolean;
  verified_tree?: string;
  strict: boolean;
}

interface PortRun {
  status: number | null;
  stdout: string;
  stderr: string;
  json: () => {
    ok: boolean;
    status?: string;
    first_unverified_slice?: string;
    verified_slices?: number;
    total_slices?: number;
    refs: { trunk_sha: string };
    warnings?: string[];
    structured_warnings?: Array<{ code: string; message: string }>;
    result?: Record<string, any> & { slices: PlanSlice[] };
    error?: { code: string; detail?: string };
  };
}

function runPort(repo: string, stateRoot: string, args: string[], extraEnv: Record<string, string> = {}): PortRun {
  const env: NodeJS.ProcessEnv = { ...process.env, ...GIT_ID, GSTACK_STATE_ROOT: stateRoot, GSTACK_HOME: stateRoot, ...extraEnv };
  for (const key of ['CI', 'GITHUB_ACTIONS', 'GITHUB_BASE_REF', 'GITHUB_EVENT_NAME', 'GSTACK_PORT_CI_EVENT']) {
    if (!(key in extraEnv)) delete env[key];
  }
  const r = spawnSync(BUN, [...bunIsolationArgs(), PORT_BIN, ...args], { cwd: repo, encoding: 'utf8', timeout: 180_000, env });
  const stdout = r.stdout ?? '';
  return { status: r.status, stdout, stderr: r.stderr ?? '', json: () => JSON.parse(stdout) };
}

function newRepo(): { repo: string; state: string; tools: string } {
  const repo = makeTempDir('gstack-port-edges-repo-');
  const state = makeTempDir('gstack-port-edges-state-');
  const tools = makeTempDir('gstack-port-edges-tools-');
  git(repo, ['init', '-q', '-b', 'main']);
  return { repo, state, tools };
}

function writeConfig(repo: string, extra: Record<string, unknown>): void {
  write(
    repo,
    '.gstack/port.json',
    JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'trunk',
      paths: { port_paths: ['src/**'], test_globs: ['test/**'] },
      ...extra,
    }),
  );
}

function landSlices(repo: string, mergeBase: string, trunkSha: string, slices: readonly PlanSlice[]): string[] {
  const holder = makeTempDir('gstack-port-edges-land-');
  const wt = path.join(holder, 'wt');
  git(holder, ['clone', '-q', '-c', 'core.autocrlf=false', repo, wt]);
  git(wt, ['checkout', '-q', '--detach', mergeBase]);
  const trees: string[] = [];
  for (const slice of slices) {
    for (const f of slice.deleted_files) git(wt, ['rm', '-q', '-f', '--ignore-unmatch', '--', f]);
    for (const f of slice.files) git(wt, ['checkout', trunkSha, '--', f]);
    for (const part of [...(slice.file_parts ?? [])].sort((a, b) => a.path.localeCompare(b.path) || a.part_index - b.part_index)) {
      git(wt, ['apply', '--index', '--whitespace=nowarn', '-'], part.patch);
    }
    trees.push(git(wt, ['write-tree']));
  }
  return trees;
}

describe('generic text-cutting fixes', () => {
  test('Fix 1: block-comment leading-space lines never distort indentUnit', () => {
    const withJsDoc = [
      'export interface Store {',
      '  /**',
      '   * First doc line.',
      '   * Second doc line.',
      '   * Third doc line.',
      '   * Fourth doc line.',
      '   * Fifth doc line.',
      '   */',
      '  readOne(id: string): string;',
      '/*',
      ' * 1-space lead line A',
      ' * 1-space lead line B',
      ' * 1-space lead line C',
      ' * 1-space lead line D',
      ' * 1-space lead line E',
      ' * 1-space lead line F',
      ' */',
      '  writeOne(id: string): void;',
      '}',
      '',
    ].join('\n');
    expect(indentUnit(withJsDoc)).toBe(2);
    const fourSpace = [
      '/*',
      ' * line 1',
      ' * line 2',
      ' * line 3',
      ' * line 4',
      ' */',
      'class Widget:',
      '    def run(self):',
      '        return 1',
      '',
    ].join('\n');
    expect(indentUnit(fourSpace)).toBe(4);
  });

  test('Fix 2: never splits inside block comments, multi-line strings, unbalanced brackets, or mismatched removed/inserted multi-line strings', () => {
    const fromStr = [
      'export const A = `line 1',
      'keep 1',
      'keep 2',
      'keep 3',
      'keep 4',
      'keep 5',
      'old end`;',
      '',
    ].join('\n');
    const toStr = [
      'export const A = `new line 1',
      'keep 1',
      'keep 2',
      'keep 3',
      'keep 4',
      'keep 5',
      'new end`;',
      '',
    ].join('\n');
    const pr2Hunks = splitIntoHunks(fromStr, toStr, 'changed');
    expect(pr2Hunks.hunks).toHaveLength(1);
    const pr3Cut = cutChunks(fromStr, toStr, 'changed');
    expect(pr3Cut.hunks.every((_, i) => i === 0 || pr3Cut.glued[i])).toBe(true);

    const fromOpen = 'export const X = `hello\nworld`;\nexport const Y = 1;\n';
    const toOpen = 'export const X = `hello\nnew1\nnew2`;\nexport const Y = 2;\n';
    const cutOpen = cutChunks(fromOpen, toOpen, 'changed');
    for (let i = 0; i < cutOpen.hunks.length; i += 1) {
      const partial = cutOpen.segs
        .map((s) => ('same' in s ? s.same : s.hunk.id <= i ? s.hunk.newText : s.hunk.oldText))
        .join('');
      expect(lineStates(partial).sound).toBe(true);
    }

    const fromComment = '/* start old\nkeep1\nkeep2\nkeep3\nkeep4\nkeep5\nend old */\nexport const ok = 1;\n';
    const toComment = '/* start new\nkeep1\nkeep2\nkeep3\nkeep4\nkeep5\nend new */\nexport const ok = 1;\n';
    expect(splitIntoHunks(fromComment, toComment, 'changed').hunks).toHaveLength(1);

    expect(statementChunks('  open({\n    a: 1,\n    b: 2,\n')).toHaveLength(1);
    expect(scrubNoise("fn f<'a, 'b>(x: &'a str) -> &'b str { x }")).not.toContain('     ');
  });

  test('Fix 3: whole-new-file rule keeps newly added files intact unless a single added file exceeds the cap', () => {
    const { repo, state, tools } = newRepo();
    write(repo, 'tsconfig.json', JSON.stringify({
      compilerOptions: { target: 'esnext', module: 'esnext', moduleResolution: 'bundler', strict: true, noEmit: true, skipLibCheck: true, types: [], lib: ['esnext'] },
      include: ['src'],
    }) + '\n');
    write(repo, 'src/existing.ts', 'export const existing = 1;\n');
    fs.writeFileSync(path.join(tools, 'edges.mjs'), 'process.stdout.write("");\n');
    writeConfig(repo, {
      limits: { cap_source_lines: 25 },
      commands: {
        edges_cmd: { argv: [BUN, path.join(tools, 'edges.mjs')] },
        verify_cmd: { argv: [BUN, TSC_JS, '--pretty', 'false', '-p', 'tsconfig.json'], timeout_ms: 120_000 },
      },
    });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(
      repo,
      'src/added-mod.ts',
      [
        'const helper = 1;',
        'function partA(): number { return helper + 1; }',
        'function partB(): number { return partA() + 1; }',
        'export function publicEntry(): number { return partB(); }',
        '',
      ].join('\n'),
    );
    write(
      repo,
      'src/other-mod.ts',
      [
        'const helper = 2;',
        'export function otherEntry(): number { return helper; }',
        '',
      ].join('\n'),
    );
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const r = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--json']);
    expect(r.status).toBe(0);
    const plan = r.json().result!;
    expect(plan.plan_status).toBe('verified');
    expect(plan.slices.flatMap((s) => s.file_parts ?? [])).toEqual([]);
    expect(plan.slices.flatMap((s) => s.files).sort()).toEqual(['src/added-mod.ts', 'src/other-mod.ts']);
  });
});

describe('edges_cmd contract, parsing, and security', () => {
  test('parses valid JSONL edges including base side, end_line, member, and bidirectional/co_land, and rejects malformed records', () => {
    const valid = [
      JSON.stringify({ from: { path: 'src/a.ts', line: 10 }, to: { path: 'src/b.ts', line: 3, end_line: 8, member: 'foo' }, kind: 'value' }),
      '',
      JSON.stringify({ from: { path: './src/iface.ts', line: 5 }, to: { path: 'src/table.ts', line: 12 }, kind: 'co_land' }),
      JSON.stringify({ from: { path: 'src/old.ts', line: 4, side: 'base' }, to: { path: 'src/caller.ts', line: 9, side: 'base' }, kind: 'removes', side: 'base' }),
    ].join('\n');
    const edges = parseEdgesJsonl(valid);
    expect(edges).toHaveLength(3);
    expect(edges[0]!.to.member).toBe('foo');
    expect(edges[1]!.bidirectional).toBe(true);
    expect(edges[1]!.from.path).toBe('src/iface.ts');
    expect(edges[2]!.side).toBe('base');

    expect(() => parseEdgesJsonl('not json')).toThrow(/not valid JSON/);
    expect(() => parseEdgesJsonl(JSON.stringify({ from: { path: '../escape.ts' }, to: { path: 'src/a.ts' } }))).toThrow(/safe repo-relative/);
    expect(() => parseEdgesJsonl(JSON.stringify({ from: { path: 'src/a.ts', line: 0 }, to: { path: 'src/b.ts' } }))).toThrow(/positive integer/);
    expect(() => parseEdgesJsonl(JSON.stringify({ from: { path: 'src/a.ts' }, to: { path: 'src/b.ts' }, kind: 'bogus' }))).toThrow(/kind/);
  });

  test('parseEdgesCmdFlag accepts JSON argv array, CommandSpec object, or single executable, and rejects shell strings', () => {
    expect(parseEdgesCmdFlag('["bun","scripts/edges.ts"]')).toEqual({ argv: ['bun', 'scripts/edges.ts'] });
    expect(parseEdgesCmdFlag('{"argv":["./edges.sh"],"timeout_ms":5000}')).toEqual({ argv: ['./edges.sh'], timeout_ms: 5000 });
    expect(parseEdgesCmdFlag('./scripts/edges.sh')).toEqual({ argv: ['./scripts/edges.sh'] });
    expect(() => parseEdgesCmdFlag('bun scripts/edges.ts')).toThrow(/does not split shell strings/);
  });

  test('refuses --edges-cmd under --ci, enforces --allow-repo-commands, refuses pull_request_target, and has no cap override', () => {
    const { repo, state, tools } = newRepo();
    fs.writeFileSync(path.join(tools, 'edges.mjs'), 'process.stdout.write("");\n');
    write(repo, 'src/a.ts', 'export const a = 1;\n');
    writeConfig(repo, {
      limits: { cap_source_lines: 20 },
      commands: {
        edges_cmd: { argv: [BUN, path.join(tools, 'edges.mjs')] },
        verify_cmd: { argv: [BUN, '-e', 'process.exit(0)'] },
      },
    });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/a.ts', 'export const a = 2;\n');
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const ciFlag = runPort(repo, state, ['plan', '--ci', '--edges-cmd', '["echo"]', '--json']);
    expect(ciFlag.status).toBe(2);
    expect(ciFlag.json().error?.detail).toContain('--edges-cmd is refused in CI mode');

    const noConsentDraft = runPort(repo, state, ['plan', '--trust', 'worktree', '--json']);
    expect(noConsentDraft.status).toBe(0);
    expect(noConsentDraft.json().result!.dep_order).toBe('partial_no_exec');

    const noConsentVerify = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--json']);
    expect(noConsentVerify.status).toBe(3);
    expect(noConsentVerify.json().error?.code).toBe('PORT_COMMANDS_DISABLED');

    const prt = runPort(repo, state, ['plan', '--trust', 'worktree', '--allow-repo-commands', '--json'], { GITHUB_EVENT_NAME: 'pull_request_target' });
    expect(prt.status).toBe(2);
    expect(prt.json().error?.code).toBe('PORT_UNSAFE_CI_EVENT');

    const bypass = runPort(repo, state, ['plan', '--trust', 'worktree', '--allow-oversized', '--json']);
    expect(bypass.status).toBe(2);
  });
});

describe('edges_cmd exact topological / SCC planning + verification', () => {
  test('orders a TypeScript hub interface, three implementations, keyed table, and callers at strict cap with plan == check-slice', () => {
    const { repo, state, tools } = newRepo();
    const sections = ['alpha', 'beta', 'gamma'] as const;
    const spacer = (tag: string) => Array.from({ length: 5 }, (_, i) => '  // ' + tag + ' note ' + i).join('\n') + '\n';
    const makeFiles = (extra: number): Record<string, string> => {
      const sec = (s: string, fn: (n: string) => string) => spacer(s) + Array.from({ length: extra + 1 }, (_, i) => fn(s + 'Op' + i)).join('');
      const files: Record<string, string> = {
        'tsconfig.json': JSON.stringify({
          compilerOptions: { target: 'esnext', module: 'esnext', moduleResolution: 'bundler', strict: true, noEmit: true, skipLibCheck: true, types: [], lib: ['esnext'] },
          include: ['src'],
        }) + '\n',
        'src/contract.ts': 'export interface Contract {\n' + sections.map((s) => sec(s, (n) => '  ' + n + '(id: string): string;\n')).join('') + '}\n',
        'src/costs.ts': "import type { Contract } from './contract';\nexport const COSTS: Record<keyof Contract, number> = {\n" + sections.map((s) => sec(s, (n) => '  ' + n + ': ' + n.length + ',\n')).join('') + '};\n',
      };
      for (const impl of ['one', 'two', 'three']) {
        files['src/impl-' + impl + '.ts'] =
          "import type { Contract } from './contract';\nexport class " + impl[0]!.toUpperCase() + impl.slice(1) + 'Impl implements Contract {\n' +
          sections.map((s) => sec(s, (n) => '  ' + n + '(id: string): string {\n    return ' + JSON.stringify(impl + ':' + n) + ' + id;\n  }\n')).join('') + '}\n';
      }
      files['src/caller.ts'] =
        "import type { Contract } from './contract';\nexport function runAll(c: Contract): string[] {\n  return [" +
        sections.flatMap((s) => Array.from({ length: extra + 1 }, (_, i) => 'c.' + s + 'Op' + i + "('x')")).join(', ') +
        '];\n}\n';
      return files;
    };

    const edgesScript = [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      'const trunk = process.env.GSTACK_PORT_TRUNK_WORKTREE;',
      'const emit = (from, to, kind) => console.log(JSON.stringify({ from, to, kind }));',
      "const contractLines = fs.readFileSync(path.join(trunk, 'src/contract.ts'), 'utf8').split('\\n');",
      'const sigLine = new Map();',
      'contractLines.forEach((l, i) => { const m = /^  ([a-zA-Z0-9_]+)\\(/.exec(l); if (m) sigLine.set(m[1], i + 1); });',
      "for (const impl of ['one', 'two', 'three']) {",
      "  const p = 'src/impl-' + impl + '.ts';",
      "  fs.readFileSync(path.join(trunk, p), 'utf8').split('\\n').forEach((l, i) => {",
      '    const m = /^  ([a-zA-Z0-9_]+)\\(/.exec(l);',
      "    if (m && sigLine.has(m[1])) emit({ path: 'src/contract.ts', line: sigLine.get(m[1]) }, { path: p, line: i + 1 }, 'implements');",
      '  });',
      '}',
      "fs.readFileSync(path.join(trunk, 'src/costs.ts'), 'utf8').split('\\n').forEach((l, i) => {",
      '  const m = /^  ([a-zA-Z0-9_]+):/.exec(l);',
      '  if (m && sigLine.has(m[1])) {',
      "    emit({ path: 'src/costs.ts', line: i + 1 }, { path: 'src/contract.ts', line: sigLine.get(m[1]) }, 'type');",
      "    emit({ path: 'src/contract.ts', line: sigLine.get(m[1]) }, { path: 'src/costs.ts', line: i + 1 }, 'implements');",
      '  }',
      '});',
      "fs.readFileSync(path.join(trunk, 'src/caller.ts'), 'utf8').split('\\n').forEach((l, i) => {",
      '  for (const m of l.matchAll(/c\\.([a-zA-Z0-9_]+)\\(/g)) {',
      "    if (sigLine.has(m[1])) emit({ path: 'src/caller.ts', line: i + 1 }, { path: 'src/contract.ts', line: sigLine.get(m[1]) }, 'value');",
      '  }',
      '});',
    ].join('\n');
    fs.writeFileSync(path.join(tools, 'ts-edges.mjs'), edgesScript);

    for (const [rel, text] of Object.entries(makeFiles(0))) write(repo, rel, text);
    writeConfig(repo, {
      limits: { cap_source_lines: 40 },
      commands: {
        edges_cmd: { argv: [BUN, path.join(tools, 'ts-edges.mjs')] },
        verify_cmd: { argv: [BUN, TSC_JS, '--pretty', 'false', '-p', 'tsconfig.json'], timeout_ms: 120_000 },
      },
    });
    const mergeBase = commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    for (const [rel, text] of Object.entries(makeFiles(5))) write(repo, rel, text);
    const trunkSha = commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const outPath = path.join(makeTempDir(), 'plan.json');
    const r = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--write', outPath, '--json']);
    expect(r.status).toBe(0);
    const plan = r.json().result!;
    expect(plan.plan_status).toBe('verified');
    expect(plan.dep_order).toBe('full');
    expect(plan.cap_source_lines).toBe(40);
    expect(plan.slices.length).toBeGreaterThanOrEqual(4);
    expect(plan.slices.every((s) => s.verification === 'verified' && s.ready_to_cut === true && s.source_lines <= 40)).toBe(true);
    expect(plan.slices.reduce((n, s) => n + s.source_lines, 0)).toBe(plan.total_source_lines);
    expect(plan.verify.runs).toBe(1 + plan.slices.length);

    const trees = landSlices(repo, mergeBase, trunkSha, plan.slices);
    expect(trees).toEqual(plan.slices.map((s) => s.verified_tree!));
    expect(trees[trees.length - 1]).toBe(git(repo, ['rev-parse', trunkSha + '^{tree}']));

    for (const [i, slice] of plan.slices.entries()) {
      const parent = i === 0 ? mergeBase : git(repo, ['rev-parse', 'refs/heads/land-' + i]);
      const commit = git(repo, ['commit-tree', slice.verified_tree!, '-p', parent, '-m', slice.id]);
      git(repo, ['update-ref', 'refs/heads/land-' + (i + 1), commit]);
      const checked = runPort(repo, state, ['check-slice', '--trust', 'worktree', '--base', parent, '--head', commit, '--override-base', '--json']);
      expect(checked.status).toBe(0);
      expect(checked.json().result!.source_lines).toBe(slice.source_lines);
    }

    const resumed = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--verify-resume', outPath, '--json']);
    expect(resumed.status).toBe(0);
    expect(resumed.json().result!.verify.runs).toBe(0);

    const otherEdges = path.join(tools, 'empty-edges.mjs');
    fs.writeFileSync(otherEdges, 'process.stdout.write("");\n');
    const badResume = runPort(repo, state, [
      'plan', '--trust', 'worktree', '--verify', '--allow-repo-commands',
      '--edges-cmd', JSON.stringify([BUN, otherEdges]),
      '--verify-resume', outPath, '--json',
    ]);
    expect(badResume.status).toBe(2);
  });

  test('orders a language-agnostic custom syntax + base-side removal via CLI --edges-cmd', () => {
    const { repo, state, tools } = newRepo();
    const checker = [
      "import fs from 'node:fs';",
      'let bad = 0;',
      'const defs = new Map();',
      "for (const f of fs.readdirSync('src')) {",
      "  const p = 'src/' + f;",
      "  const lines = fs.readFileSync(p, 'utf8').split('\\n');",
      '  defs.set(p, new Set(lines.map((l) => /^define (\\w+)$/.exec(l)?.[1]).filter(Boolean)));',
      '}',
      "for (const f of fs.readdirSync('src')) {",
      "  const p = 'src/' + f;",
      "  fs.readFileSync(p, 'utf8').split('\\n').forEach((l, i) => {",
      '    const m = /^use (\\S+) (\\w+)$/.exec(l);',
      "    if (m && !defs.get(m[1])?.has(m[2])) { console.error(p + ':' + (i + 1) + ': error: missing ' + m[2] + ' in ' + m[1]); bad++; }",
      '  });',
      '}',
      'process.exit(bad ? 1 : 0);',
    ].join('\n');
    const edges = [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      'const scan = (root) => {',
      '  const defs = new Map();',
      '  const uses = [];',
      "  for (const f of fs.readdirSync(path.join(root, 'src'))) {",
      "    const p = 'src/' + f;",
      "    fs.readFileSync(path.join(root, p), 'utf8').split('\\n').forEach((l, i) => {",
      '      const d = /^define (\\w+)$/.exec(l);',
      "      if (d) defs.set(p + ':' + d[1], { path: p, line: i + 1 });",
      '      const u = /^use (\\S+) (\\w+)$/.exec(l);',
      "      if (u) uses.push({ from: { path: p, line: i + 1 }, target: u[1] + ':' + u[2] });",
      '    });',
      '  }',
      '  return { defs, uses };',
      '};',
      'const t = scan(process.env.GSTACK_PORT_TRUNK_WORKTREE);',
      "for (const u of t.uses) { const d = t.defs.get(u.target); if (d) console.log(JSON.stringify({ from: u.from, to: d, kind: 'value' })); }",
      'const b = scan(process.env.GSTACK_PORT_BASE_WORKTREE);',
      'for (const u of b.uses) {',
      '  if (!t.defs.has(u.target) && b.defs.has(u.target)) {',
      "    console.log(JSON.stringify({ from: { ...b.defs.get(u.target), side: 'base' }, to: { ...u.from, side: 'base' }, kind: 'removes', side: 'base' }));",
      '  }',
      '}',
    ].join('\n');
    fs.writeFileSync(path.join(tools, 'toy-check.mjs'), checker);
    fs.writeFileSync(path.join(tools, 'toy-edges.mjs'), edges);

    const pad = '# keep 1\n# keep 2\n# keep 3\n# keep 4\n# keep 5\n';
    write(repo, 'src/lib.toy', 'define oldFn\n' + pad);
    write(repo, 'src/app.toy', 'use src/lib.toy oldFn\n');
    writeConfig(repo, {
      limits: { cap_source_lines: 3 },
      commands: { verify_cmd: { argv: [BUN, path.join(tools, 'toy-check.mjs')] } },
    });
    const mergeBase = commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/lib.toy', pad + 'define newFn\n');
    write(repo, 'src/app.toy', 'use src/lib.toy newFn\n');
    const trunkSha = commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const r = runPort(repo, state, [
      'plan', '--trust', 'worktree', '--verify', '--allow-repo-commands',
      '--edges-cmd', JSON.stringify([BUN, path.join(tools, 'toy-edges.mjs')]),
      '--json',
    ]);
    expect(r.status).toBe(0);
    const plan = r.json().result!;
    expect(plan.plan_status).toBe('verified');
    expect(plan.slices.every((s) => s.source_lines <= 3 && s.verification === 'verified')).toBe(true);
    const trees = landSlices(repo, mergeBase, trunkSha, plan.slices);
    expect(trees[trees.length - 1]).toBe(git(repo, ['rev-parse', trunkSha + '^{tree}']));
  });

  test('fails closed with PORT_SLICE_SCC_OVERSIZED when an irreducible exact-edge cycle exceeds the fixed cap', () => {
    const { repo, state, tools } = newRepo();
    write(tools, 'cycle-edges.mjs', [
      "console.log(JSON.stringify({ from: { path: 'src/a.txt' }, to: { path: 'src/b.txt' }, kind: 'co_land', bidirectional: true }));",
    ].join('\n'));
    write(repo, 'src/a.txt', 'a1\na2\n');
    write(repo, 'src/b.txt', 'b1\nb2\n');
    writeConfig(repo, {
      limits: { cap_source_lines: 4 },
      commands: { edges_cmd: { argv: [BUN, path.join(tools, 'cycle-edges.mjs')] } },
    });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/a.txt', 'a1_new\na2_new\n');
    write(repo, 'src/b.txt', 'b1_new\nb2_new\n');
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    // Without --allow-repo-commands, edges_cmd is never executed and plan warns with dep_order=partial_no_exec.
    const noExec = runPort(repo, state, ['plan', '--trust', 'worktree', '--json']);
    expect(noExec.status).toBe(0);
    expect(noExec.json().result?.dep_order).toBe('partial_no_exec');
    expect((noExec.json().result?.warnings ?? []).some((w: string) => w.includes('edges_cmd'))).toBe(true);

    // With --allow-repo-commands, the 6-line bidirectional cycle exceeds cap 4 and fails closed.
    const r = runPort(repo, state, ['plan', '--trust', 'worktree', '--allow-repo-commands', '--json']);
    expect(r.status).toBe(1);
    expect(r.json().error?.code).toBe('PORT_SLICE_SCC_OVERSIZED');
  });

  test('repairs a missing edge omitted by edges_cmd via verify_cmd diagnostics + bisection under strict cap', () => {
    const { repo, state, tools } = newRepo();
    write(tools, 'check-order.mjs', [
      "import fs from 'node:fs';",
      "const a = fs.readFileSync('src/a.toy', 'utf8');",
      "const b = fs.readFileSync('src/b.toy', 'utf8');",
      "if (a.includes('callB') && !b.includes('defB')) {",
      "  console.error('src/a.toy:1:1: error: defB is not defined');",
      "  process.exit(1);",
      "}",
    ].join('\n'));
    // Deliberately emits ZERO edges — forces verify_cmd diagnostic repair to discover a.toy -> b.toy!
    write(tools, 'empty-edges.mjs', "process.stdout.write('');\n");
    write(repo, 'src/a.toy', 'oldA1\noldA2\n');
    write(repo, 'src/b.toy', 'oldB1\noldB2\n');
    writeConfig(repo, {
      limits: { cap_source_lines: 4 },
      commands: {
        edges_cmd: { argv: [BUN, path.join(tools, 'empty-edges.mjs')] },
        verify_cmd: { argv: [BUN, path.join(tools, 'check-order.mjs')] },
      },
    });
    const mergeBase = commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/a.toy', 'callB\nnewA2\n');
    write(repo, 'src/b.toy', 'defB\nnewB2\n');
    const trunkSha = commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const outPath = path.join(makeTempDir(), 'plan.json');
    const r = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--write', outPath, '--json']);
    expect(r.status).toBe(0);
    const plan = r.json().result!;
    expect(plan.plan_status).toBe('verified');
    expect(plan.slices.length).toBe(2);
    expect(plan.slices[0]!.files).toContain('src/b.toy');
    expect(plan.slices[1]!.files).toContain('src/a.toy');
    expect(plan.slices.every((s) => s.source_lines <= 4 && s.verification === 'verified')).toBe(true);
    const trees = landSlices(repo, mergeBase, trunkSha, plan.slices);
    expect(trees[trees.length - 1]).toBe(git(repo, ['rev-parse', trunkSha + '^{tree}']));

    // --verify-resume reuses the verified slices cleanly when config/refs match.
    const resumed = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--verify-resume', outPath, '--allow-repo-commands', '--json']);
    expect(resumed.status).toBe(0);
    expect(resumed.json().result?.plan_status).toBe('verified');
    expect(resumed.json().result?.verify?.runs).toBe(0);
    expect(resumed.json().result?.verify?.verified_slices).toBe(2);
  });

  test('keeps lifetime quote annotations balanced across generic angle/comma/plus/paren contexts', () => {
    const base = [
      "pub struct Holder<'a, T: 'a + Sync> {",
      "    pub inner: &'a T,",
      "}",
      "",
      "pub fn keep_a<'a>(x: &'a str) -> &'a str { x }",
      "",
      "pub fn keep_b<'a, 'b>(a: &'a str, b: &'b str) -> &'a str { a }",
      "",
    ].join('\n');
    const head = [
      "pub struct Holder<'a, T: 'a + Sync> {",
      "    pub inner: &'a T,",
      "}",
      "",
      "pub fn keep_a<'a>(x: &'a str) -> &'a str { x }",
      "",
      "pub fn added_one<'a>(v: &'a str) -> &'a str {",
      "    let _tag = ('a', v);",
      "    v",
      "}",
      "",
      "pub fn keep_b<'a, 'b>(a: &'a str, b: &'b str) -> &'a str { a }",
      "",
      "pub fn added_two<'a, 'b: 'a>(x: &'a str, _y: &'b str) -> &'a str {",
      "    x",
      "}",
      "",
    ].join('\n');
    const cut = cutChunks(base, head, 'changed');
    expect(cut.hunks.length).toBe(2);
    expect(cut.glued.every((g) => !g)).toBe(true);
  });

  test('supports double --verify-resume across partially-landed file_parts without duplicating files and file_parts', () => {
    const { repo, state, tools } = newRepo();
    const pad = Array.from({ length: 6 }, (_, i) => '// keep line ' + i).join('\n') + '\n';
    const baseText = [
      'export function baseOne(): number { return 1; }',
      pad,
      'export function baseTwo(): number { return 2; }',
      pad,
      'export function baseThree(): number { return 3; }',
      '',
    ].join('\n');
    const headText = [
      'export function baseOne(): number { return 1; }',
      'export function addedOne(): number { return 10; }',
      'export function addedOneB(): number { return 11; }',
      pad,
      'export function baseTwo(): number { return 2; }',
      'export function addedTwo(): number { return 20; }',
      'export function addedTwoB(): number { return 21; }',
      pad,
      'export function baseThree(): number { return 3; }',
      'export function addedThree(): number { return 30; }',
      'export function addedThreeB(): number { return 31; }',
      '',
    ].join('\n');
    write(tools, 'noop-edges.mjs', "process.stdout.write('');\n");
    write(tools, 'always-ok.mjs', 'process.exit(0);\n');
    write(repo, 'src/big.ts', baseText);
    writeConfig(repo, {
      limits: { cap_source_lines: 2 },
      commands: {
        edges_cmd: { argv: [BUN, path.join(tools, 'noop-edges.mjs')] },
        verify_cmd: { argv: [BUN, path.join(tools, 'always-ok.mjs')] },
      },
    });
    const mergeBase = commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/big.ts', headText);
    const trunkSha = commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const plan1 = path.join(makeTempDir(), 'p1.json');
    const plan2 = path.join(makeTempDir(), 'p2.json');
    const plan3 = path.join(makeTempDir(), 'p3.json');

    // Run 1: stop after baseline + 1 verified slice (file_parts landed for chunk 1; remaining chunks sit in unverified tail).
    const r1 = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--max-verify-runs', '2', '--write', plan1, '--json']);
    expect(r1.status).toBe(1);
    const p1 = JSON.parse(fs.readFileSync(plan1, 'utf8'));
    expect(p1.verify.verified_slices).toBe(1);
    for (const s of p1.slices) {
      const partPaths = new Set((s.file_parts ?? []).map((fp: { path: string }) => fp.path));
      expect(s.files.some((f: string) => partPaths.has(f))).toBe(false);
    }

    // Run 2: resume from plan1, stop after 1 more verified slice (exercises double-resume across prior file_parts).
    const r2 = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--verify-resume', plan1, '--allow-repo-commands', '--max-verify-runs', '1', '--write', plan2, '--json']);
    expect(r2.status).toBe(1);
    const p2 = JSON.parse(fs.readFileSync(plan2, 'utf8'));
    expect(p2.verify.verified_slices).toBe(2);
    for (const s of p2.slices) {
      const partPaths = new Set((s.file_parts ?? []).map((fp: { path: string }) => fp.path));
      expect(s.files.some((f: string) => partPaths.has(f))).toBe(false);
    }

    // Run 3: resume from plan2 and finish to 100% verified with byte-exact final tree.
    const r3 = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--verify-resume', plan2, '--allow-repo-commands', '--write', plan3, '--json']);
    expect(r3.status).toBe(0);
    const p3 = r3.json().result!;
    expect(p3.plan_status).toBe('verified');
    expect(p3.slices.every((s) => s.verification === 'verified' && s.source_lines <= 2)).toBe(true);
    const trees = landSlices(repo, mergeBase, trunkSha, p3.slices);
    expect(trees[trees.length - 1]).toBe(git(repo, ['rev-parse', trunkSha + '^{tree}']));
  });

  test('bisects smoke_cmd failures in smoke-only mode and certifies the winning prefix with full verify+smoke', () => {
    const { repo, state, tools } = newRepo();
    const logPath = path.join(makeTempDir(), 'stage-log.txt');
    write(tools, 'empty-edges.mjs', "process.stdout.write('');\n");
    write(tools, 'verify-count.mjs', [
      "import fs from 'node:fs';",
      'fs.appendFileSync(' + JSON.stringify(logPath) + ', "verify\\n");',
      'process.exit(0);',
    ].join('\n'));
    // Smoke fails only when bad.toy landed WITHOUT fix.toy (and emits no file diagnostics to force bisection).
    write(tools, 'smoke-check.mjs', [
      "import fs from 'node:fs';",
      'fs.appendFileSync(' + JSON.stringify(logPath) + ', "smoke\\n");',
      "const bad = fs.readFileSync('src/bad.toy', 'utf8');",
      "const fix = fs.readFileSync('src/fix.toy', 'utf8');",
      "if (bad.includes('boom') && !fix.includes('guard')) process.exit(1);",
      'process.exit(0);',
    ].join('\n'));
    write(repo, 'src/a1.toy', 'v0\n');
    write(repo, 'src/a2.toy', 'v0\n');
    write(repo, 'src/bad.toy', 'v0\n');
    write(repo, 'src/fix.toy', 'v0\n');
    writeConfig(repo, {
      limits: { cap_source_lines: 6 },
      commands: {
        edges_cmd: { argv: [BUN, path.join(tools, 'empty-edges.mjs')] },
        verify_cmd: { argv: [BUN, path.join(tools, 'verify-count.mjs')] },
        smoke_cmd: { argv: [BUN, path.join(tools, 'smoke-check.mjs')] },
      },
    });
    const mergeBase = commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/a1.toy', 'v1\n');
    write(repo, 'src/a2.toy', 'v1\n');
    write(repo, 'src/bad.toy', 'boom\n');
    write(repo, 'src/fix.toy', 'guard\n');
    const trunkSha = commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const r = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--json']);
    expect(r.status).toBe(0);
    const plan = r.json().result!;
    expect(plan.plan_status).toBe('verified');
    const trees = landSlices(repo, mergeBase, trunkSha, plan.slices);
    expect(trees[trees.length - 1]).toBe(git(repo, ['rev-parse', trunkSha + '^{tree}']));
    const stages = fs.readFileSync(logPath, 'utf8').trim().split('\n');
    const verifyCount = stages.filter((s) => s === 'verify').length;
    const smokeCount = stages.filter((s) => s === 'smoke').length;
    // Smoke-only bisection probes ran smoke without re-running verify, so smokeCount > verifyCount.
    expect(smokeCount).toBeGreaterThan(verifyCount);
  });

  test('ties diagnostics in unchanged caller files to pending providers instead of only deferring', () => {
    const { repo, state, tools } = newRepo();
    write(tools, 'empty-edges.mjs', "process.stdout.write('');\n");
    // Unchanged src/caller.toy calls calleeFn() which requires newHelper from pending src/provider.toy.
    write(tools, 'unchanged-caller-check.mjs', [
      "import fs from 'node:fs';",
      "const callee = fs.readFileSync('src/callee.toy', 'utf8');",
      "const provider = fs.readFileSync('src/provider.toy', 'utf8');",
      "if (callee.includes('requireNewHelper') && !provider.includes('function newHelper')) {",
      "  console.error('src/caller.toy:1:1: error: missing newHelper for calleeFn');",
      '  process.exit(1);',
      '}',
      'process.exit(0);',
    ].join('\n'));
    write(repo, 'src/caller.toy', 'calleeFn(ctx)\n');
    write(repo, 'src/callee.toy', 'export function calleeFn() { return 1; }\n');
    write(repo, 'src/provider.toy', 'export function oldHelper() { return 1; }\n');
    writeConfig(repo, {
      limits: { cap_source_lines: 2 },
      commands: {
        edges_cmd: { argv: [BUN, path.join(tools, 'empty-edges.mjs')] },
        verify_cmd: { argv: [BUN, path.join(tools, 'unchanged-caller-check.mjs')] },
      },
    });
    const mergeBase = commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/callee.toy', 'export function calleeFn() { return requireNewHelper(); }\n');
    write(repo, 'src/provider.toy', 'export function newHelper() { return 2; }\n');
    const trunkSha = commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const r = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--json']);
    expect(r.status).toBe(0);
    const plan = r.json().result!;
    expect(plan.plan_status).toBe('verified');
    expect(plan.slices[0]!.files).toContain('src/provider.toy');
    expect(plan.slices[1]!.files).toContain('src/callee.toy');
    const trees = landSlices(repo, mergeBase, trunkSha, plan.slices);
    expect(trees[trees.length - 1]).toBe(git(repo, ['rev-parse', trunkSha + '^{tree}']));
  });

  test('counts uncounted-to-counted zero-edit renames identically to check-slice', () => {
    const { repo, state, tools } = newRepo();
    write(tools, 'empty-edges.mjs', "process.stdout.write('');\n");
    write(tools, 'pass.mjs', 'process.exit(0);\n');
    const body = ['a = 1', 'b = 2', 'c = 3', 'd = 4', 'e = 5', 'f = 6'].join('\n') + '\n';
    write(repo, 'docs/moved.txt', body);
    write(repo, 'src/other.toy', 'x = 0\n');
    writeConfig(repo, {
      limits: { cap_source_lines: 6 },
      commands: {
        edges_cmd: { argv: [BUN, path.join(tools, 'empty-edges.mjs')] },
        verify_cmd: { argv: [BUN, path.join(tools, 'pass.mjs')] },
      },
    });
    const mergeBase = commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    git(repo, ['mv', 'docs/moved.txt', 'src/moved.toy']);
    write(repo, 'src/other.toy', 'x = 1\n');
    const trunkSha = commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const r = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--json']);
    expect(r.status).toBe(0);
    const plan = r.json().result!;
    expect(plan.plan_status).toBe('verified');
    // Renamed 6-line file + 2-line edit (added_plus_deleted) exceed cap 6 together, so they land in 2 slices (6 + 2, never 0 + 2).
    expect(plan.slices.length).toBe(2);
    expect(plan.slices.map((s) => s.source_lines).sort((a, b) => a - b)).toEqual([2, 6]);
    const trees = landSlices(repo, mergeBase, trunkSha, plan.slices);
    expect(trees[trees.length - 1]).toBe(git(repo, ['rev-parse', trunkSha + '^{tree}']));
  });

  test('fails closed under verify_scope=port_paths when output has only incidental out-of-scope path:line', () => {
    const { repo, state, tools } = newRepo();
    write(tools, 'empty-edges.mjs', "process.stdout.write('');\n");
    write(tools, 'incidental-fail.mjs', [
      "import fs from 'node:fs';",
      "const s = fs.readFileSync('src/a.toy', 'utf8');",
      "if (s.includes('v1')) {",
      "  console.error('tests/helper.test.ts:1: info: starting check');",
      "  console.error('fatal: internal verification failure with no file location');",
      '  process.exit(1);',
      '}',
      'process.exit(0);',
    ].join('\n'));
    write(repo, 'tests/helper.test.ts', 'export const ok = true;\n');
    write(repo, 'src/a.toy', 'v0\n');
    writeConfig(repo, {
      limits: { cap_source_lines: 10 },
      commands: {
        edges_cmd: { argv: [BUN, path.join(tools, 'empty-edges.mjs')] },
        verify_cmd: { argv: [BUN, path.join(tools, 'incidental-fail.mjs')] },
        verify_scope: 'port_paths',
      },
    });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/a.toy', 'v1\n');
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const r = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--json']);
    expect(r.status).not.toBe(0);
    expect(r.json().error?.code).toBe('PORT_SLICE_VERIFY_FAILED');
  });

  test('runs setup_cmd on baseWorktreeDir before invoking edges_cmd during --verify-resume', () => {
    const { repo, state, tools } = newRepo();
    write(tools, 'setup.mjs', [
      "import fs from 'node:fs';",
      "fs.writeFileSync('.setup-marker', 'ready');",
    ].join('\n'));
    write(tools, 'require-setup-edges.mjs', [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "const baseDir = process.env.GSTACK_PORT_BASE_WORKTREE;",
      "if (!baseDir || !fs.existsSync(path.join(baseDir, '.setup-marker'))) {",
      "  console.error('missing .setup-marker in base worktree');",
      '  process.exit(2);',
      '}',
      "process.stdout.write('');",
    ].join('\n'));
    write(tools, 'pass.mjs', 'process.exit(0);\n');
    write(repo, 'src/a.toy', 'a0\n');
    write(repo, 'src/b.toy', 'b0\n');
    write(repo, 'src/c.toy', 'c0\n');
    writeConfig(repo, {
      limits: { cap_source_lines: 2 },
      commands: {
        setup_cmd: { argv: [BUN, path.join(tools, 'setup.mjs')] },
        edges_cmd: { argv: [BUN, path.join(tools, 'require-setup-edges.mjs')] },
        verify_cmd: { argv: [BUN, path.join(tools, 'pass.mjs')] },
      },
    });
    const mergeBase = commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/a.toy', 'a1\n');
    write(repo, 'src/b.toy', 'b1\n');
    write(repo, 'src/c.toy', 'c1\n');
    const trunkSha = commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const planPath = path.join(state, 'resume-setup-plan.json');
    const r1 = runPort(repo, state, [
      'plan', '--trust', 'worktree', '--verify', '--allow-repo-commands',
      '--max-verify-runs', '2', '--write', planPath, '--json',
    ]);
    expect(r1.status).not.toBe(0);

    expect(fs.existsSync(planPath)).toBe(true);

    const r2 = runPort(repo, state, [
      'plan', '--trust', 'worktree', '--verify', '--verify-resume', planPath,
      '--allow-repo-commands', '--write', planPath, '--json',
    ]);
    expect(r2.status).toBe(0);
    const plan = r2.json().result!;
    expect(plan.plan_status).toBe('verified');
    const trees = landSlices(repo, mergeBase, trunkSha, plan.slices);
    expect(trees[trees.length - 1]).toBe(git(repo, ['rev-parse', trunkSha + '^{tree}']));
  });

  test('rejects unsafe integer coordinates and bounds huge end_line range projection', () => {
    expect(() =>
      parseEdgesJsonl(JSON.stringify({ from: { path: 'src/a.toy', line: 1, end_line: 1e20 }, to: { path: 'src/b.toy', line: 1 } })),
    ).toThrow(/positive integer/i);

    const { repo, state, tools } = newRepo();
    write(tools, 'huge-span-edges.mjs', [
      "const max = Number.MAX_SAFE_INTEGER;",
      "console.log(JSON.stringify({ from: { path: 'src/big.toy', line: 1, end_line: max }, to: { path: 'src/dep.toy', line: 1, end_line: max } }));",
    ].join('\n'));
    write(repo, 'src/dep.toy', 'd0\n');
    write(repo, 'src/big.toy', 'fn a() {\n  return 1;\n}\n\nfn b() {\n  return 2;\n}\n');
    writeConfig(repo, {
      limits: { cap_source_lines: 4 },
      commands: { edges_cmd: { argv: [BUN, path.join(tools, 'huge-span-edges.mjs')] } },
    });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/dep.toy', 'd1\n');
    write(repo, 'src/big.toy', 'fn a() {\n  return 10;\n}\n\nfn b() {\n  return 20;\n}\n');
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const t0 = Date.now();
    const r = runPort(repo, state, ['plan', '--trust', 'worktree', '--allow-repo-commands', '--json']);
    expect(r.status).toBe(0);
    expect(Date.now() - t0).toBeLessThan(15_000);
  });

  test('emits PORT_SLICE_SCC_OVERSIZED in verified mode and finalized part_id in cut_commands', () => {
    const { repo, state, tools } = newRepo();
    write(tools, 'cycle-edges.mjs', [
      "console.log(JSON.stringify({ from: { path: 'src/x.toy' }, to: { path: 'src/y.toy' }, kind: 'co_land', bidirectional: true }));",
    ].join('\n'));
    write(tools, 'pass.mjs', 'process.exit(0);\n');
    write(repo, 'src/x.toy', 'x0\nx0b\n');
    write(repo, 'src/y.toy', 'y0\ny0b\n');
    writeConfig(repo, {
      limits: { cap_source_lines: 4 },
      commands: {
        edges_cmd: { argv: [BUN, path.join(tools, 'cycle-edges.mjs')] },
        verify_cmd: { argv: [BUN, path.join(tools, 'pass.mjs')] },
      },
    });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/x.toy', 'x1\nx1b\n');
    write(repo, 'src/y.toy', 'y1\ny1b\n');
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const r = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--json']);
    expect(r.status).not.toBe(0);
    expect(r.json().error?.code).toBe('PORT_SLICE_SCC_OVERSIZED');

    // Also verify finalized part_id values appear in cut_commands on multi-part split plans.
    const repo2 = newRepo();
    const pad = Array.from({ length: 6 }, (_, i) => '// keep ' + i).join('\n');
    write(repo2.tools, 'empty-edges.mjs', "process.stdout.write('');\n");
    write(repo2.tools, 'pass.mjs', 'process.exit(0);\n');
    write(repo2.repo, 'src/multi.toy', ['fn a() { v = 1 }', pad, 'fn b() { v = 2 }', pad, 'fn c() { v = 3 }', ''].join('\n'));
    writeConfig(repo2.repo, {
      limits: { cap_source_lines: 2 },
      commands: {
        edges_cmd: { argv: [BUN, path.join(repo2.tools, 'empty-edges.mjs')] },
        verify_cmd: { argv: [BUN, path.join(repo2.tools, 'pass.mjs')] },
      },
    });
    commitAll(repo2.repo, 'base');
    git(repo2.repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo2.repo, 'src/multi.toy', ['fn a() { v = 10 }', pad, 'fn b() { v = 20 }', pad, 'fn c() { v = 30 }', ''].join('\n'));
    commitAll(repo2.repo, 'trunk');
    git(repo2.repo, ['checkout', '-q', 'main']);

    const r2 = runPort(repo2.repo, repo2.state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--json']);
    expect(r2.status).toBe(0);
    const partSlices = r2.json().result!.slices.filter((s) => (s.file_parts?.length ?? 0) > 0);
    expect(partSlices.length).toBeGreaterThanOrEqual(2);
    for (const s of partSlices) {
      for (const fp of s.file_parts ?? []) {
        expect(fp.part_id).not.toBe(fp.path + '#part');
        expect(s.cut_commands.some((cmd) => cmd.includes(fp.part_id))).toBe(true);
      }
      expect(s.cut_commands.some((cmd) => cmd.includes('#part ('))).toBe(false);
    }
  });

  test('resolves verify_cmd.cwd diagnostics and fails closed on unresolved compiler errors under verify_scope=port_paths', () => {
    const { repo, state, tools } = newRepo();
    write(tools, 'empty-edges.mjs', "process.stdout.write('');\n");
    write(tools, 'cwd-verify.mjs', [
      "import fs from 'node:fs';",
      "if (!fs.existsSync('src/a.toy')) process.exit(0);",
      "if (fs.readFileSync('src/a.toy', 'utf8').includes('a1') && !fs.readFileSync('src/dep.toy', 'utf8').includes('d1')) {",
      "  console.error('src/a.toy:1:1: error: missing dep');",
      "  process.exit(1);",
      "}",
      "process.exit(0);",
    ].join('\n'));
    write(tools, 'unresolved-verify.mjs', [
      "import fs from 'node:fs';",
      "if (fs.readFileSync('src/a.toy', 'utf8').includes('a1')) {",
      "  console.error('../other/out.toy:1:1: error: out of scope');",
      "  console.error('ghost/missing.toy:2:1: error: unresolved error');",
      "  process.exit(1);",
      "}",
      "process.exit(0);",
    ].join('\n'));
    write(repo, 'pkg/src/dep.toy', 'd0\n');
    write(repo, 'pkg/src/a.toy', 'a0\n');
    write(repo, 'other/out.toy', 'o0\n');
    writeConfig(repo, {
      paths: { port_paths: ['pkg/src/**'], test_globs: ['tests/**'], fixture_globs: [], strict_globs: [], shared_paths: [] },
      limits: { cap_source_lines: 2 },
      commands: {
        verify_scope: 'port_paths',
        edges_cmd: { argv: [BUN, path.join(tools, 'empty-edges.mjs')] },
        verify_cmd: { argv: [BUN, path.join(tools, 'cwd-verify.mjs')], cwd: 'pkg' },
      },
    });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'pkg/src/dep.toy', 'd1\n');
    write(repo, 'pkg/src/a.toy', 'a1\n');
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    // With cwd='pkg', src/a.toy resolves to pkg/src/a.toy (counted), so dep must land before a.
    const r = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--json']);
    expect(r.status).toBe(0);
    const slices = r.json().result!.slices;
    const depIdx = slices.findIndex((s) => s.files.includes('pkg/src/dep.toy'));
    const aIdx = slices.findIndex((s) => s.files.includes('pkg/src/a.toy'));
    expect(depIdx).toBeGreaterThanOrEqual(0);
    expect(aIdx).toBeGreaterThan(depIdx);

    // Mixed resolved out-of-scope + unresolved compiler error must fail closed (never pass silently).
    writeConfig(repo, {
      paths: { port_paths: ['pkg/src/**'], test_globs: ['tests/**'], fixture_globs: [], strict_globs: [], shared_paths: [] },
      limits: { cap_source_lines: 10 },
      commands: {
        verify_scope: 'port_paths',
        edges_cmd: { argv: [BUN, path.join(tools, 'empty-edges.mjs')] },
        verify_cmd: { argv: [BUN, path.join(tools, 'unresolved-verify.mjs')], cwd: 'pkg' },
      },
    });
    const rFail = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--json']);
    expect(rFail.status).not.toBe(0);
    expect(rFail.json().error?.code).toBe('PORT_SLICE_VERIFY_FAILED');
  });

  test('scopes edges_cmd inventory to migration paths while carrying in-scope excluded docs and test_globs', () => {
    const { repo, state, tools } = newRepo();
    const seenPath = path.join(tools, 'seen-changed.json');
    write(tools, 'capture-edges.mjs', [
      "import fs from 'node:fs';",
      "fs.copyFileSync(process.env.GSTACK_PORT_CHANGED_FILES_JSON, " + JSON.stringify(seenPath) + ");",
      "process.stdout.write('');",
    ].join('\n'));
    write(tools, 'pass.mjs', 'process.exit(0);\n');
    write(repo, 'src/a.toy', 'a0\n');
    write(repo, 'src/notes.md', 'doc0\n');
    write(repo, 'tests/a.test.toy', 't0\n');
    write(repo, 'ops/deploy.sh', 'echo 0\n');
    writeConfig(repo, {
      paths: { port_paths: ['src/**'], test_globs: ['tests/**'], fixture_globs: ['**/*.md'], strict_globs: [], shared_paths: [] },
      limits: { cap_source_lines: 10 },
      commands: {
        edges_cmd: { argv: [BUN, path.join(tools, 'capture-edges.mjs')] },
        verify_cmd: { argv: [BUN, path.join(tools, 'pass.mjs')] },
      },
    });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/a.toy', 'a1\n');
    write(repo, 'src/notes.md', 'doc1\n');
    write(repo, 'tests/a.test.toy', 't1\n');
    write(repo, 'ops/deploy.sh', 'echo 1\n');
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const r = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--json']);
    expect(r.status).toBe(0);
    const plan = r.json().result!;
    expect(plan.plan_status).toBe('verified');
    const allPlanned = plan.slices.flatMap((s) => s.files);
    expect(allPlanned).toContain('src/a.toy');
    expect(allPlanned).toContain('src/notes.md');
    expect(allPlanned).toContain('tests/a.test.toy');
    expect(allPlanned).not.toContain('ops/deploy.sh');
    const seen = JSON.parse(fs.readFileSync(seenPath, 'utf8')) as { files: Array<{ path: string }> };
    expect(seen.files.map((f) => f.path)).not.toContain('ops/deploy.sh');
    expect(seen.files.map((f) => f.path)).toContain('src/a.toy');
    expect(seen.files.map((f) => f.path)).toContain('src/notes.md');
    expect(seen.files.map((f) => f.path)).toContain('tests/a.test.toy');
  });

  test('projects member_map.depends_on edges and folds plan_hints into verify config_sha', () => {
    const { repo, state, tools } = newRepo();
    write(tools, 'empty-edges.mjs', "process.stdout.write('');\n");
    write(tools, 'pass.mjs', 'process.exit(0);\n');
    write(repo, 'src/aaa/consumer.toy', 'c0\n');
    write(repo, 'src/zzz/provider.toy', 'p0\n');
    write(repo, '.gstack/member-map.json', JSON.stringify([
      { id: 'provider', paths: ['src/zzz/**'], depends_on: [] },
      { id: 'consumer', paths: ['src/aaa/**'], depends_on: ['provider'] },
    ], null, 2) + '\n');
    writeConfig(repo, {
      member_map_file: '.gstack/member-map.json',
      limits: { cap_source_lines: 2 },
      commands: {
        edges_cmd: { argv: [BUN, path.join(tools, 'empty-edges.mjs')] },
        verify_cmd: { argv: [BUN, path.join(tools, 'pass.mjs')] },
      },
    });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/aaa/consumer.toy', 'c1\n');
    write(repo, 'src/zzz/provider.toy', 'p1\n');
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const planPath = path.join(state, 'member-plan.json');
    const r = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--write', planPath, '--json']);
    expect(r.status).toBe(0);
    const slices = r.json().result!.slices;
    const provIdx = slices.findIndex((s) => s.files.includes('src/zzz/provider.toy'));
    const consIdx = slices.findIndex((s) => s.files.includes('src/aaa/consumer.toy'));
    expect(provIdx).toBeGreaterThanOrEqual(0);
    expect(consIdx).toBeGreaterThan(provIdx);

    // Changing plan_hints must change verify.config_sha and refuse stale --verify-resume.
    writeConfig(repo, {
      member_map_file: '.gstack/member-map.json',
      limits: { cap_source_lines: 2 },
      plan_hints: { land_after: [{ path: 'src/zzz/provider.toy', after: 'src/aaa/consumer.toy' }] },
      commands: {
        edges_cmd: { argv: [BUN, path.join(tools, 'empty-edges.mjs')] },
        verify_cmd: { argv: [BUN, path.join(tools, 'pass.mjs')] },
      },
    });
    const rStale = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--verify-resume', planPath, '--allow-repo-commands', '--json']);
    expect(rStale.status).not.toBe(0);
    expect(rStale.json().error?.code).toBe('PORT_USAGE');
  });

  test('exports GSTACK_PORT_WORKTREE and updates GSTACK_PORT_BASE to resumed tree on --verify-resume', () => {
    const { repo, state, tools } = newRepo();
    const envLog = path.join(tools, 'edges-env-log.jsonl');
    write(tools, 'log-env-edges.mjs', [
      "import fs from 'node:fs';",
      "const row = {",
      "  argBase: process.argv[2],",
      "  worktree: process.env.GSTACK_PORT_WORKTREE,",
      "  trunkWorktree: process.env.GSTACK_PORT_TRUNK_WORKTREE,",
      "  base: process.env.GSTACK_PORT_BASE,",
      "  mergeBase: process.env.GSTACK_PORT_MERGE_BASE,",
      "  fromTree: process.env.GSTACK_PORT_FROM_TREE,",
      "};",
      "fs.appendFileSync(" + JSON.stringify(envLog) + ", JSON.stringify(row) + '\\n');",
      "process.stdout.write('');",
    ].join('\n'));
    write(tools, 'pass.mjs', 'process.exit(0);\n');
    write(repo, 'src/a.toy', 'a0\n');
    write(repo, 'src/b.toy', 'b0\n');
    write(repo, 'src/c.toy', 'c0\n');
    writeConfig(repo, {
      limits: { cap_source_lines: 2 },
      commands: {
        edges_cmd: { argv: [BUN, path.join(tools, 'log-env-edges.mjs'), '{base}'] },
        verify_cmd: { argv: [BUN, path.join(tools, 'pass.mjs')] },
      },
    });
    const mergeBase = commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/a.toy', 'a1\n');
    write(repo, 'src/b.toy', 'b1\n');
    write(repo, 'src/c.toy', 'c1\n');
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const planPath = path.join(state, 'resume-env-plan.json');
    const r1 = runPort(repo, state, [
      'plan', '--trust', 'worktree', '--verify', '--allow-repo-commands',
      '--max-verify-runs', '2', '--write', planPath, '--json',
    ]);
    expect(r1.status).not.toBe(0);
    const r2 = runPort(repo, state, [
      'plan', '--trust', 'worktree', '--verify', '--verify-resume', planPath,
      '--allow-repo-commands', '--write', planPath, '--json',
    ]);
    expect(r2.status).toBe(0);

    const rows = fs.readFileSync(envLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, string>);
    expect(rows.length).toBe(2);
    // Run 1 (fresh): GSTACK_PORT_WORKTREE matches trunkWorktree; base is mergeBase.
    expect(rows[0]!.worktree).toBe(rows[0]!.trunkWorktree);
    expect(rows[0]!.base).toBe(mergeBase);
    expect(rows[0]!.argBase).toBe(mergeBase);
    expect(rows[0]!.mergeBase).toBe(mergeBase);
    // Run 2 (resumed after 1 verified slice): base/argBase switches to resumed fromTree while mergeBase stays original commit.
    expect(rows[1]!.worktree).toBe(rows[1]!.trunkWorktree);
    expect(rows[1]!.mergeBase).toBe(mergeBase);
    expect(rows[1]!.fromTree).not.toBe(git(repo, ['rev-parse', mergeBase + '^{tree}']));
    expect(rows[1]!.base).toBe(rows[1]!.fromTree);
    expect(rows[1]!.argBase).toBe(rows[1]!.fromTree);
  });

  test('skips oversized/binary blobs before cat-file --batch and keeps newline paths uncuttable', async () => {
    const { loadAtomFiles } = await import('../lib/port/verify-atoms');
    const { repo, state, tools } = newRepo();
    write(tools, 'empty-edges.mjs', "process.stdout.write('');\n");
    write(tools, 'pass.mjs', 'process.exit(0);\n');
    write(repo, 'src/small.toy', 's0\n');
    // Excluded large binary asset (> 2 MB) alongside normal source file.
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src/asset.bin'), Buffer.alloc(2_200_000, 0x00));
    writeConfig(repo, {
      paths: { port_paths: ['src/**'], test_globs: ['tests/**'], fixture_globs: ['**/*.bin'], strict_globs: [], shared_paths: [] },
      limits: { cap_source_lines: 10 },
      commands: {
        edges_cmd: { argv: [BUN, path.join(tools, 'empty-edges.mjs')] },
        verify_cmd: { argv: [BUN, path.join(tools, 'pass.mjs')] },
      },
    });
    const mergeBase = commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/small.toy', 's1\n');
    fs.writeFileSync(path.join(repo, 'src/asset.bin'), Buffer.alloc(2_200_000, 0x01));
    const trunkSha = commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const r = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--json']);
    expect(r.status).toBe(0);
    const plan = r.json().result!;
    expect(plan.plan_status).toBe('verified');
    const trees = landSlices(repo, mergeBase, trunkSha, plan.slices);
    expect(trees[trees.length - 1]).toBe(git(repo, ['rev-parse', trunkSha + '^{tree}']));

    // Path containing newline is treated as uncuttable (hf === null) even when counted text.
    const smallOid = git(repo, ['rev-parse', trunkSha + ':src/small.toy']);
    const baseOid = git(repo, ['rev-parse', mergeBase + ':src/small.toy']);
    const loaded = loadAtomFiles(
      repo,
      [{
        status: 'M',
        path: 'src/bad\nname.toy',
        oldMode: '100644',
        newMode: '100644',
        oldOid: baseOid,
        newOid: smallOid,
        added: 1,
        deleted: 1,
        binary: false,
        symlink: false,
      }],
      () => ({ counted: true, lines: 1, excluded: 0, strict: false, strictReasons: [] }),
      () => 0,
      'added',
    );
    expect(loaded.length).toBe(1);
    expect(loaded[0]!.hf).toBeNull();
  });

  test('preserves whole-file co_land edges targeting unchanged declaration lines above changed bodies', () => {
    const { repo, state, tools } = newRepo();
    write(tools, 'decl-line-edges.mjs', [
      "console.log(JSON.stringify({ from: { path: 'src/a.toy', line: 1 }, to: { path: 'src/b.toy', line: 1 }, kind: 'co_land', bidirectional: true }));",
    ].join('\n'));
    write(tools, 'pass.mjs', 'process.exit(0);\n');
    write(repo, 'src/a.toy', 'fn alpha() {\n  return 1;\n}\n');
    write(repo, 'src/b.toy', 'fn beta() {\n  return 1;\n}\n');
    writeConfig(repo, {
      limits: { cap_source_lines: 4 },
      commands: {
        edges_cmd: { argv: [BUN, path.join(tools, 'decl-line-edges.mjs')] },
        verify_cmd: { argv: [BUN, path.join(tools, 'pass.mjs')] },
      },
    });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    // Line 1 (declaration) is unchanged; only line 2 (body) changed in both files.
    write(repo, 'src/a.toy', 'fn alpha() {\n  return 10;\n}\n');
    write(repo, 'src/b.toy', 'fn beta() {\n  return 20;\n}\n');
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    // Both files fit together in cap 4; co_land on unchanged line 1 must land them in the same slice.
    const r = runPort(repo, state, ['plan', '--trust', 'worktree', '--allow-repo-commands', '--json']);
    expect(r.status).toBe(0);
    const slices = r.json().result!.slices;
    const aIdx = slices.findIndex((s) => s.files.includes('src/a.toy'));
    const bIdx = slices.findIndex((s) => s.files.includes('src/b.toy'));
    expect(aIdx).toBeGreaterThanOrEqual(0);
    expect(aIdx).toBe(bIdx);

    // At cap 1, the 2-line co_land cycle must fail closed with PORT_SLICE_SCC_OVERSIZED (proving edge was not dropped).
    const rCap = runPort(repo, state, ['plan', '--trust', 'worktree', '--cap', '1', '--allow-repo-commands', '--json']);
    expect(rCap.status).not.toBe(0);
    expect(rCap.json().error?.code).toBe('PORT_SLICE_SCC_OVERSIZED');
  });

  test('refuses to create or overwrite --write plan file when edges_cmd fails with PORT_SLICE_SCC_OVERSIZED', () => {
    const { repo, state, tools } = newRepo();
    write(tools, 'cycle-edges.mjs', [
      "console.log(JSON.stringify({ from: { path: 'src/x.toy' }, to: { path: 'src/y.toy' }, kind: 'co_land', bidirectional: true }));",
    ].join('\n'));
    write(tools, 'pass.mjs', 'process.exit(0);\n');
    write(repo, 'src/x.toy', 'x0a\nx0b\nx0c\n');
    write(repo, 'src/y.toy', 'y0a\ny0b\ny0c\n');
    writeConfig(repo, {
      limits: { cap_source_lines: 4 },
      commands: {
        edges_cmd: { argv: [BUN, path.join(tools, 'cycle-edges.mjs')] },
        verify_cmd: { argv: [BUN, path.join(tools, 'pass.mjs')] },
      },
    });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/x.toy', 'x1a\nx1b\nx1c\n');
    write(repo, 'src/y.toy', 'y1a\ny1b\ny1c\n');
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    // Draft mode: must leave no file when destination does not exist, and report oversized_sccs in error payload.
    const freshOut = path.join(state, 'must-not-exist.json');
    const rDraft = runPort(repo, state, ['plan', '--trust', 'worktree', '--allow-repo-commands', '--write', freshOut, '--json']);
    expect(rDraft.status).not.toBe(0);
    expect(rDraft.json().error?.code).toBe('PORT_SLICE_SCC_OVERSIZED');
    expect(fs.existsSync(freshOut)).toBe(false);

    // Draft mode with pre-existing destination: must keep existing file untouched byte-for-byte.
    const sentinel = '{"keep":"prior-valid-plan"}\n';
    const existingOut = path.join(state, 'existing-valid.json');
    fs.writeFileSync(existingOut, sentinel);
    const rDraftKeep = runPort(repo, state, ['plan', '--trust', 'worktree', '--allow-repo-commands', '--write', existingOut, '--json']);
    expect(rDraftKeep.status).not.toBe(0);
    expect(rDraftKeep.json().error?.code).toBe('PORT_SLICE_SCC_OVERSIZED');
    expect(fs.readFileSync(existingOut, 'utf8')).toBe(sentinel);

    // Verified mode: also leaves destination untouched on PORT_SLICE_SCC_OVERSIZED.
    const rVerifyKeep = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--write', existingOut, '--json']);
    expect(rVerifyKeep.status).not.toBe(0);
    expect(rVerifyKeep.json().error?.code).toBe('PORT_SLICE_SCC_OVERSIZED');
    expect(fs.readFileSync(existingOut, 'utf8')).toBe(sentinel);
  });

  test('hashes full member_map paths and depends_on in computeVerifyConfigSha so --verify-resume rejects stale member deps', () => {
    const { repo, state, tools } = newRepo();
    write(tools, 'empty-edges.mjs', "process.stdout.write('');\n");
    write(tools, 'pass.mjs', 'process.exit(0);\n');
    write(repo, 'src/aaa/a.toy', 'a0\n');
    write(repo, 'src/zzz/b.toy', 'b0\n');
    write(repo, '.gstack/member-map.json', JSON.stringify([
      { id: 'alpha', paths: ['src/aaa/**'], depends_on: [] },
      { id: 'beta', paths: ['src/zzz/**'], depends_on: [] },
    ], null, 2) + '\n');
    writeConfig(repo, {
      member_map_file: '.gstack/member-map.json',
      limits: { cap_source_lines: 2 },
      commands: {
        edges_cmd: { argv: [BUN, path.join(tools, 'empty-edges.mjs')] },
        verify_cmd: { argv: [BUN, path.join(tools, 'pass.mjs')] },
      },
    });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/aaa/a.toy', 'a1\n');
    write(repo, 'src/zzz/b.toy', 'b1\n');
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const planPath = path.join(state, 'member-deps-plan.json');
    const r1 = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--write', planPath, '--json']);
    expect(r1.status).toBe(0);

    // Mutate only non-strict member_map.depends_on in worktree without changing git pins or file inventory.
    write(repo, '.gstack/member-map.json', JSON.stringify([
      { id: 'alpha', paths: ['src/aaa/**'], depends_on: ['beta'] },
      { id: 'beta', paths: ['src/zzz/**'], depends_on: [] },
    ], null, 2) + '\n');
    const rResume = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--verify-resume', planPath, '--allow-repo-commands', '--json']);
    expect(rResume.status).not.toBe(0);
    expect(rResume.json().error?.code).toBe('PORT_USAGE');
  });

  test('glues delimiter-kind replacements ({ to [) and keeps multiline double-quoted and raw strings uncut', () => {
    // Delimiter-kind mismatch at identical depth: changing { ... } to [ ... ] around unchanged entries must glue opener & closer.
    const fromObj = [
      'const items = {',
      '  ...one,',
      '  ...two,',
      '  ...three,',
      '  ...four,',
      '  ...five,',
      '};',
      '',
    ].join('\n');
    const toArr = [
      'const items = [',
      '  ...one,',
      '  ...two,',
      '  ...three,',
      '  ...four,',
      '  ...five,',
      '];',
      '',
    ].join('\n');
    const delimCut = cutChunks(fromObj, toArr, 'added');
    expect(delimCut.hunks.length).toBe(2);
    expect(delimCut.glued[1]).toBe(true);
    expect(delimCut.regionOf[0]).toBe(delimCut.regionOf[1]);

    // Ordinary multiline double-quoted string literal (e.g. multi-line &str) must never split into statement chunks.
    const multilineDouble = [
      'const MSG: &str = "line one',
      'line two',
      'line three";',
      '',
    ].join('\n');
    const mlCut = cutChunks('', multilineDouble, 'added');
    expect(mlCut.hunks.length).toBe(1);
    expect(statementChunks(multilineDouble)).toEqual([multilineDouble]);

    // Raw #-delimited multiline string literal must also stay whole.
    const rawMulti = [
      'const RAW: &str = r#"line "one"',
      'line two',
      'line three"#;',
      '',
    ].join('\n');
    const rawCut = cutChunks('', rawMulti, 'added');
    expect(rawCut.hunks.length).toBe(1);
    expect(statementChunks(rawMulti)).toEqual([rawMulti]);
  });

  test('failsInVerifyScope fails closed on truncated output and chained or test verify_cmd', () => {
    const baseRes = {
      argv: ['tsc', '--noEmit'],
      exitCode: 1,
      signalCode: null,
      timedOut: false,
      outputCapExceeded: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutRaw: Buffer.from(''),
      stderrRaw: Buffer.from(''),
      stdoutRedacted: '',
      stderrRedacted: '',
      durationMs: 1,
    };
    const outOfScopeOutput = 'test/excluded.test.ts(1,1): error TS2322: out-of-scope\n';
    const common = {
      verifyScope: 'port_paths' as const,
      output: outOfScopeOutput,
      worktreeDir: ROOT,
      resolve: (p: string) => (p === 'test/excluded.test.ts' ? p : null),
      diagnosticPaths: ['test/excluded.test.ts'],
      isCounted: (p: string) => p.startsWith('src/'),
    };
    // Single compile-only command with non-truncated out-of-scope error is filtered out
    expect(failsInVerifyScope({ ...common, verifyCmd: { argv: ['tsc', '--noEmit'] }, res: baseRes })).toBe(false);
    // Truncated stdout/stderr fails closed even for a single compile-only command
    expect(failsInVerifyScope({ ...common, verifyCmd: { argv: ['tsc', '--noEmit'] }, res: { ...baseRes, stdoutTruncated: true } })).toBe(true);
    expect(failsInVerifyScope({ ...common, verifyCmd: { argv: ['tsc', '--noEmit'] }, res: { ...baseRes, stderrTruncated: true } })).toBe(true);
    // Chained or test-running verify_cmd fails closed under verify_scope: port_paths
    expect(failsInVerifyScope({ ...common, verifyCmd: { argv: ['sh', '-c', 'tsc --noEmit && pytest'] }, res: baseRes })).toBe(true);
    expect(failsInVerifyScope({ ...common, verifyCmd: { argv: ['pytest'] }, res: baseRes })).toBe(true);
  });

  test.skipIf(process.platform === 'win32')(
    'edges_cmd plan --verify emits PORT_VERIFY_NO_TESTS on compile-only verify_cmd and fails closed on chained verify_scope port_paths',
    () => {
      const { repo, state, tools } = newRepo();
      const binDir = path.join(tools, 'stub-bin');
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(
        path.join(binDir, 'tsc'),
        [
          '#!/bin/sh',
          'if [ "$FAIL_EXCLUDED" = "1" ] && [ -f src/a.ts ]; then',
          '  echo "test/excluded.test.ts(1,1): error TS2322: out-of-scope failure" >&2',
          '  exit 1',
          'fi',
          'exit 0',
        ].join('\n') + '\n',
        { mode: 0o755 },
      );
      fs.writeFileSync(path.join(binDir, 'pytest'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const edgesScript = path.join(tools, 'empty-edges.js');
      fs.writeFileSync(edgesScript, 'process.exit(0);\n');
      const stubPath = binDir + path.delimiter + (process.env.PATH ?? '/usr/bin:/bin');

      write(repo, 'src/base.ts', 'export const base = 1;\n');
      write(repo, 'test/excluded.test.ts', 'export const excluded = 1;\n');
      const edgesCmd = { argv: [BUN, ...bunIsolationArgs(), edgesScript] };
      writeConfig(repo, {
        limits: { cap_source_lines: 20 },
        paths: { port_paths: ['src/**'], test_globs: ['test/**'] },
        commands: {
          edges_cmd: edgesCmd,
          verify_cmd: { argv: ['tsc', '--noEmit'], env: { PATH: stubPath } },
        },
      });
      commitAll(repo, 'base');
      git(repo, ['checkout', '-q', '-b', 'trunk']);
      write(repo, 'src/a.ts', 'export const a = 1;\n');
      commitAll(repo, 'trunk');
      git(repo, ['checkout', '-q', 'main']);

      // (a) Compile-only verify_cmd under edges_cmd emits PORT_VERIFY_NO_TESTS in JSON, text, and saved plan
      const planOut = path.join(tools, 'edges-warn-plan.json');
      const warnJson = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--write', planOut, '--json']);
      expect(warnJson.status).toBe(0);
      const body = warnJson.json();
      expect(body.structured_warnings?.some((w) => w.code === 'PORT_VERIFY_NO_TESTS')).toBe(true);
      expect(body.warnings?.some((w) => w.includes('PORT_VERIFY_NO_TESTS'))).toBe(true);
      expect((body.result?.verify?.warnings ?? []).some((w: any) => w.code === 'PORT_VERIFY_NO_TESTS')).toBe(true);
      const saved = JSON.parse(fs.readFileSync(planOut, 'utf8'));
      expect((saved.verify?.warnings ?? []).some((w: any) => w.code === 'PORT_VERIFY_NO_TESTS')).toBe(true);

      const warnText = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands']);
      expect(warnText.status).toBe(0);
      expect(warnText.stdout).toContain('WARNING [PORT_VERIFY_NO_TESTS]:');

      // (b) Draft mode (without --verify) with edges_cmd emits no PORT_VERIFY_NO_TESTS warning
      const draftRun = runPort(repo, state, ['plan', '--trust', 'worktree', '--allow-repo-commands', '--json']);
      expect(draftRun.status).toBe(0);
      expect(draftRun.json().structured_warnings).toBeUndefined();

      // (c) Opt-out via commands.verify_skips_tests: true or smoke_cmd running tests suppresses warning
      writeConfig(repo, {
        limits: { cap_source_lines: 20 },
        paths: { port_paths: ['src/**'], test_globs: ['test/**'] },
        commands: {
          edges_cmd: edgesCmd,
          verify_cmd: { argv: ['tsc', '--noEmit'], env: { PATH: stubPath } },
          verify_skips_tests: true,
        },
      });
      const optOut = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--json']);
      expect(optOut.status).toBe(0);
      expect(optOut.json().structured_warnings).toBeUndefined();
      expect(optOut.json().result?.verify?.warnings).toBeUndefined();

      writeConfig(repo, {
        limits: { cap_source_lines: 20 },
        paths: { port_paths: ['src/**'], test_globs: ['test/**'] },
        commands: {
          edges_cmd: edgesCmd,
          verify_cmd: { argv: ['tsc', '--noEmit'], env: { PATH: stubPath } },
          smoke_cmd: { argv: ['pytest'], env: { PATH: stubPath } },
        },
      });
      const withSmokeTests = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--json']);
      expect(withSmokeTests.status).toBe(0);
      expect(withSmokeTests.json().structured_warnings).toBeUndefined();

      // (d) Chained verify_cmd under verify_scope: port_paths fails closed even when tsc fails only on an excluded file
      writeConfig(repo, {
        limits: { cap_source_lines: 20 },
        paths: { port_paths: ['src/**'], test_globs: ['test/**'] },
        commands: {
          edges_cmd: edgesCmd,
          verify_cmd: { argv: ['sh', '-c', 'tsc --noEmit && pytest'], env: { PATH: stubPath, FAIL_EXCLUDED: '1' } },
          verify_scope: 'port_paths',
        },
      });
      const chainedFail = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--json']);
      expect(chainedFail.status).toBe(1);
      expect(chainedFail.json().status).toBe('verify_incomplete');
      expect(chainedFail.json().result?.slices.every((s) => s.verification === 'unverified')).toBe(true);
    },
  );

test('preserves exact co_land edge anchored to an unchanged declaration line after multi-region refinement', () => {
    const { repo, state, tools } = newRepo();
    const spacer = Array.from({ length: 5 }, (_, i) => '// spacer ' + i).join('\n');
    // Line 10 in src/a.toy is unchanged `fn beta() {`; its body changes on lines 11-12.
    write(tools, 'refined-decl-edges.mjs', [
      "console.log(JSON.stringify({ from: { path: 'src/a.toy', line: 10 }, to: { path: 'src/b.toy', line: 1 }, kind: 'co_land', bidirectional: true }));",
    ].join('\n'));
    write(tools, 'pass.mjs', 'process.exit(0);\n');
    write(repo, 'src/a.toy', [
      'fn alpha() {',
      '  return 1;',
      '  let a = 1;',
      '}',
      spacer,
      'fn beta() {',
      '  return 2;',
      '  let b = 2;',
      '}',
      '',
    ].join('\n'));
    write(repo, 'src/b.toy', [
      'fn partner() {',
      '  s1();',
      '  s2();',
      '  s3();',
      '  s4();',
      '}',
      '',
    ].join('\n'));
    writeConfig(repo, {
      limits: { cap_source_lines: 6, line_count_mode: 'added' },
      commands: {
        edges_cmd: { argv: [BUN, path.join(tools, 'refined-decl-edges.mjs')] },
        verify_cmd: { argv: [BUN, path.join(tools, 'pass.mjs')] },
      },
    });
    const mergeBase = commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/a.toy', [
      'fn alpha() {',
      '  return 10;',
      '  let a = 10;',
      '}',
      spacer,
      'fn beta() {',
      '  return 20;',
      '  let b = 20;',
      '}',
      '',
    ].join('\n'));
    write(repo, 'src/b.toy', [
      'fn partner() {',
      '  n1();',
      '  n2();',
      '  n3();',
      '  n4();',
      '}',
      '',
    ].join('\n'));
    const trunkSha = commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    // Cap 6 forces src/a.toy (4L) + src/b.toy (4L) = 8L to refine src/a.toy into alpha (2L) and beta (2L).
    // The co_land edge on unchanged line 10 (`fn beta() {`) MUST keep src/b.toy (4L) in the same slice as beta's body change.
    const r6 = runPort(repo, state, ['plan', '--trust', 'worktree', '--allow-repo-commands', '--json']);
    expect(r6.status).toBe(0);
    const plan6 = r6.json().result!;
    expect(plan6.dep_order).toBe('full');
    const bSliceIdx = plan6.slices.findIndex((s) => s.files.includes('src/b.toy'));
    expect(bSliceIdx).toBeGreaterThanOrEqual(0);
    const bSlice = plan6.slices[bSliceIdx]!;
    const aPartInBSlice = (bSlice.file_parts ?? []).find((fp) => fp.path === 'src/a.toy');
    expect(aPartInBSlice).toBeDefined();
    expect(aPartInBSlice!.patch).toContain('return 20;');
    expect(aPartInBSlice!.patch).not.toContain('return 10;');
    const trees = landSlices(repo, mergeBase, trunkSha, plan6.slices);
    expect(trees[trees.length - 1]).toBe(git(repo, ['rev-parse', trunkSha + '^{tree}']));

    // Cap 5: src/b.toy (4L) + beta (2L) = 6L > 5 MUST fail closed with PORT_SLICE_SCC_OVERSIZED rather than dropping the edge.
    const r5 = runPort(repo, state, ['plan', '--trust', 'worktree', '--cap', '5', '--allow-repo-commands', '--json']);
    expect(r5.status).not.toBe(0);
    expect(r5.json().error?.code).toBe('PORT_SLICE_SCC_OVERSIZED');

    // Non-block unchanged line anchor (line 5, spacer comment) under cap 5 must also be conservatively retained.
    write(tools, 'spacer-line-edges.mjs', [
      "console.log(JSON.stringify({ from: { path: 'src/a.toy', line: 5 }, to: { path: 'src/b.toy', line: 1 }, kind: 'co_land', bidirectional: true }));",
    ].join('\n'));
    const rSpacer = runPort(repo, state, [
      'plan', '--trust', 'worktree', '--cap', '5', '--allow-repo-commands',
      '--edges-cmd', JSON.stringify([BUN, path.join(tools, 'spacer-line-edges.mjs')]),
      '--json',
    ]);
    expect(rSpacer.status).not.toBe(0);
    expect(rSpacer.json().error?.code).toBe('PORT_SLICE_SCC_OVERSIZED');
  });

  test('orders and repairs an interface-member addition across many implementing files without stalling', () => {
    const implCount = 12; // Exceeds MAX_PROVIDER_FILES (6)
    const pad = Array.from({ length: 5 }, (_, i) => '// pad ' + i).join('\n');
    const tsconfig = JSON.stringify({
      compilerOptions: { target: 'esnext', module: 'esnext', moduleResolution: 'bundler', strict: true, noEmit: true, skipLibCheck: true, types: [], lib: ['esnext'] },
      include: ['src'],
    }) + '\n';

    // Subcase A: interface adds 4 required methods across 4 regions + new type, with 12 implementing files
    // and edges_cmd omitting reverse iface -> impl edges. Must converge cleanly without stalling or spinning.
    {
      const { repo, state, tools } = newRepo();
      write(repo, 'tsconfig.json', tsconfig);
      write(repo, 'src/service.ts', [
        'export interface BaseInput { raw: string; }',
        pad,
        'export interface Service {',
        '  ping(): string;',
        '}',
        '',
      ].join('\n'));
      for (let i = 1; i <= implCount; i += 1) {
        const tag = String(i).padStart(2, '0');
        write(repo, 'src/impl-' + tag + '.ts', [
          "import type { Service } from './service';",
          'export class Impl' + tag + ' implements Service {',
          '  ping(): string { return "ok"; }',
          '}',
          '',
        ].join('\n'));
      }
      write(repo, 'src/caller.ts', [
        "import type { Service } from './service';",
        'export function run(s: Service): string {',
        '  return s.ping();',
        '}',
        '',
      ].join('\n'));
      write(tools, 'forward-edges.mjs', [
        "const emit = (from, to, kind) => console.log(JSON.stringify({ from, to, kind }));",
        'for (let i = 1; i <= ' + implCount + '; i += 1) {',
        "  const tag = String(i).padStart(2, '0');",
        "  emit({ path: 'src/impl-' + tag + '.ts', line: 1 }, { path: 'src/service.ts', line: 2 }, 'type');",
        '}',
        "emit({ path: 'src/caller.ts', line: 3 }, { path: 'src/service.ts', line: 10 }, 'value');",
      ].join('\n'));
      writeConfig(repo, {
        limits: { cap_source_lines: 14 },
        commands: {
          edges_cmd: { argv: [BUN, path.join(tools, 'forward-edges.mjs')] },
          verify_cmd: { argv: [BUN, TSC_JS, '--pretty', 'false', '-p', 'tsconfig.json'], timeout_ms: 120_000 },
        },
      });
      const mergeBase = commitAll(repo, 'base');
      git(repo, ['checkout', '-q', '-b', 'trunk']);
      write(repo, 'src/service.ts', [
        'export interface BaseInput { raw: string; }',
        'export interface SyncInput { key: string; }',
        pad,
        'export interface Service {',
        '  ping(): string;',
        '  syncA(input: SyncInput): number;',
        pad,
        '  syncB(input: SyncInput): number;',
        pad,
        '  syncC(input: SyncInput): number;',
        pad,
        '  syncD(input: SyncInput): number;',
        '}',
        '',
      ].join('\n'));
      for (let i = 1; i <= implCount; i += 1) {
        const tag = String(i).padStart(2, '0');
        write(repo, 'src/impl-' + tag + '.ts', [
          "import type { Service, SyncInput } from './service';",
          'export class Impl' + tag + ' implements Service {',
          '  ping(): string { return "ok"; }',
          '  syncA(input: SyncInput): number { return input.key.length + 1; }',
          '  syncB(input: SyncInput): number { return input.key.length + 2; }',
          '  syncC(input: SyncInput): number { return input.key.length + 3; }',
          '  syncD(input: SyncInput): number { return input.key.length + 4; }',
          '}',
          '',
        ].join('\n'));
      }
      write(repo, 'src/caller.ts', [
        "import type { Service } from './service';",
        'export function run(s: Service): string {',
        "  return s.ping() + s.syncA({ key: 'a' }) + s.syncB({ key: 'b' }) + s.syncC({ key: 'c' }) + s.syncD({ key: 'd' });",
        '}',
        '',
      ].join('\n'));
      const trunkSha = commitAll(repo, 'trunk');
      git(repo, ['checkout', '-q', 'main']);

      const r = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--max-verify-runs', '25', '--json']);
      expect(r.status).toBe(0);
      const plan = r.json().result!;
      expect(plan.plan_status).toBe('verified');
      expect(plan.slices.every((s) => s.verification === 'verified' && s.source_lines <= 14)).toBe(true);
      const trees = landSlices(repo, mergeBase, trunkSha, plan.slices);
      expect(trees[trees.length - 1]).toBe(git(repo, ['rev-parse', trunkSha + '^{tree}']));
    }

    // Subcase B: edges_cmd emits impl -> service import edge on unchanged interface header while service adds a
    // required member. Verify/repair must not stall at slice 0; it must recover and land all implementing files first.
    {
      const { repo, state, tools } = newRepo();
      write(repo, 'tsconfig.json', tsconfig);
      write(repo, 'src/service.ts', [
        'export interface Service {',
        '  ping(): string;',
        '}',
        '',
      ].join('\n'));
      for (let i = 1; i <= implCount; i += 1) {
        const tag = String(i).padStart(2, '0');
        write(repo, 'src/impl-' + tag + '.ts', [
          "import type { Service } from './service';",
          'export class Impl' + tag + ' implements Service {',
          '  ping(): string { return "ok"; }',
          '}',
          '',
        ].join('\n'));
      }
      write(repo, 'src/caller.ts', [
        "import type { Service } from './service';",
        'export function run(s: Service): string {',
        '  return s.ping();',
        '}',
        '',
      ].join('\n'));
      write(tools, 'import-edges.mjs', [
        "const emit = (from, to, kind) => console.log(JSON.stringify({ from, to, kind }));",
        'for (let i = 1; i <= ' + implCount + '; i += 1) {',
        "  const tag = String(i).padStart(2, '0');",
        "  emit({ path: 'src/impl-' + tag + '.ts', line: 1 }, { path: 'src/service.ts', line: 1 }, 'import');",
        '}',
        "emit({ path: 'src/caller.ts', line: 3 }, { path: 'src/service.ts', line: 3 }, 'value');",
      ].join('\n'));
      writeConfig(repo, {
        limits: { cap_source_lines: 10 },
        commands: {
          edges_cmd: { argv: [BUN, path.join(tools, 'import-edges.mjs')] },
          verify_cmd: { argv: [BUN, TSC_JS, '--pretty', 'false', '-p', 'tsconfig.json'], timeout_ms: 120_000 },
        },
      });
      const mergeBase = commitAll(repo, 'base');
      git(repo, ['checkout', '-q', '-b', 'trunk']);
      write(repo, 'src/service.ts', [
        'export interface Service {',
        '  ping(): string;',
        '  syncRecord(id: string): number;',
        '}',
        '',
      ].join('\n'));
      for (let i = 1; i <= implCount; i += 1) {
        const tag = String(i).padStart(2, '0');
        write(repo, 'src/impl-' + tag + '.ts', [
          "import type { Service } from './service';",
          'export class Impl' + tag + ' implements Service {',
          '  ping(): string { return "ok"; }',
          '  syncRecord(id: string): number { return id.length + ' + i + '; }',
          '}',
          '',
        ].join('\n'));
      }
      write(repo, 'src/caller.ts', [
        "import type { Service } from './service';",
        'export function run(s: Service): string {',
        "  return s.ping() + s.syncRecord('x');",
        '}',
        '',
      ].join('\n'));
      const trunkSha = commitAll(repo, 'trunk');
      git(repo, ['checkout', '-q', 'main']);

      const r = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--max-verify-runs', '25', '--json']);
      expect(r.status).toBe(0);
      const plan = r.json().result!;
      expect(plan.plan_status).toBe('verified');
      expect(plan.slices.every((s) => s.verification === 'verified' && s.source_lines <= 10)).toBe(true);
      const trees = landSlices(repo, mergeBase, trunkSha, plan.slices);
      expect(trees[trees.length - 1]).toBe(git(repo, ['rev-parse', trunkSha + '^{tree}']));
    }

    // Subcase C: pure dynamic repair when an existing interface method tightens its return type (ping(): 'ok')
    // across 12 implementing files (> MAX_PROVIDER_FILES=6) with service scheduled first by caller -> service.
    {
      const { repo, state, tools } = newRepo();
      write(repo, 'tsconfig.json', tsconfig);
      write(repo, 'src/service.ts', [
        'export interface Service {',
        '  ping(): string;',
        '}',
        '',
      ].join('\n'));
      for (let i = 1; i <= implCount; i += 1) {
        const tag = String(i).padStart(2, '0');
        write(repo, 'src/impl-' + tag + '.ts', [
          "import type { Service } from './service';",
          'export class Impl' + tag + ' implements Service {',
          '  ping(): string {',
          "    return 'ok';",
          '  }',
          '}',
          '',
        ].join('\n'));
      }
      write(repo, 'src/caller.ts', [
        "import type { Service } from './service';",
        'export function run(s: Service): string {',
        '  return s.ping();',
        '}',
        '',
      ].join('\n'));
      write(tools, 'caller-only-edges.mjs', [
        "console.log(JSON.stringify({ from: { path: 'src/caller.ts', line: 3 }, to: { path: 'src/service.ts', line: 2 }, kind: 'value' }));",
      ].join('\n'));
      writeConfig(repo, {
        limits: { cap_source_lines: 4 },
        commands: {
          edges_cmd: { argv: [BUN, path.join(tools, 'caller-only-edges.mjs')] },
          verify_cmd: { argv: [BUN, TSC_JS, '--pretty', 'false', '-p', 'tsconfig.json'], timeout_ms: 120_000 },
        },
      });
      const mergeBase = commitAll(repo, 'base');
      git(repo, ['checkout', '-q', '-b', 'trunk']);
      write(repo, 'src/service.ts', [
        'export interface Service {',
        "  ping(): 'ok';",
        '}',
        '',
      ].join('\n'));
      for (let i = 1; i <= implCount; i += 1) {
        const tag = String(i).padStart(2, '0');
        write(repo, 'src/impl-' + tag + '.ts', [
          "import type { Service } from './service';",
          'export class Impl' + tag + ' implements Service {',
          "  ping(): 'ok' {",
          "    return 'ok';",
          '  }',
          '}',
          '',
        ].join('\n'));
      }
      write(repo, 'src/caller.ts', [
        "import type { Service } from './service';",
        "export function run(s: Service): 'ok' {",
        '  return s.ping();',
        '}',
        '',
      ].join('\n'));
      const trunkSha = commitAll(repo, 'trunk');
      git(repo, ['checkout', '-q', 'main']);

      const r = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--max-verify-runs', '25', '--json']);
      expect(r.status).toBe(0);
      const plan = r.json().result!;
      expect(plan.plan_status).toBe('verified');
      expect(plan.slices.every((s) => s.verification === 'verified' && s.source_lines <= 4)).toBe(true);
      // Repair must learn all 12 pending implementing files in round 1 instead of repeatedly bisect-deferring service.ts.
      const deferCount = (plan.verify?.repairs ?? []).filter(
        (rep: { action: string; items: string[] }) => (rep.action === 'defer' || rep.action === 'bisect_defer') && rep.items.includes('src/service.ts'),
      ).length;
      expect(deferCount).toBeLessThanOrEqual(1);
      const trees = landSlices(repo, mergeBase, trunkSha, plan.slices);
      expect(trees[trees.length - 1]).toBe(git(repo, ['rev-parse', trunkSha + '^{tree}']));
    }
  });

  test('preserves valid providers under cascading compiler errors across 2 files and 7 atoms', () => {
    // Subcase A: direct blameCulprit 2-file / 7-atom probe (must not return 0 fixers when 7 atoms span only 2 files).
    const mkFile = (filePath: string): AtomFile => ({
      path: filePath,
      entry: { path: filePath, status: 'M', oldMode: '100644', newMode: '100644', oldOid: '0', newOid: '1', added: 1, deleted: 0, binary: false, symlink: false },
      info: { counted: true, lines: 1, excluded: 0, strict: false, strictReasons: [] },
      hf: null, regionOf: [], glued: [], scopeOf: [], spans: [],
      baseNames: new Set(), headNames: new Set(), words: new Set(), key: filePath, unit: 2, rank: 0, syms: [],
    });
    const mkAtom = (id: number, file: AtomFile, defs: string[]): Atom => ({
      id, file, kind: 'chunks', chunks: [id], level: 1, lines: 1,
      defs: new Set(defs), locals: new Set(), oldDefs: new Set(), oldLocals: new Set(),
      needs: new Map(), blockedUntil: 0, blocks: 0,
    });
    const providerFile = mkFile('src/provider.toy');
    const consumerFile = mkFile('src/consumer.toy');
    const culprit = mkAtom(100, consumerFile, ['brokenCaller']);
    const validProvider = mkAtom(1, providerFile, ['realProvider']);
    const otherAtoms = Array.from({ length: 6 }, (_, i) => mkAtom(2 + i, consumerFile, ['cascadeSym' + i]));
    const pool = [culprit, validProvider, ...otherAtoms]; // 7 pending atoms across 2 files + culprit
    const cand = new Set<Atom>([culprit]);
    const diags = [
      { path: 'src/consumer.toy', line: 10, names: ['realProvider'], text: 'missing realProvider' },
      ...otherAtoms.map((_, i) => ({ path: 'src/consumer.toy', line: 20 + i, names: ['cascadeSym' + i], text: 'cascading cascadeSym' + i })),
    ];
    const blamed = blameCulprit([culprit], cand, pool, diags, () => null, 6);
    expect(blamed).toBeGreaterThan(0);
    expect(culprit.needs.has(validProvider)).toBe(true);

    // Even when cascading diagnostics span 7 distinct files (> maxFiles=6), the unique 1-file provider is still preserved.
    const culprit2 = mkAtom(200, consumerFile, ['brokenCaller2']);
    const noiseFiles = Array.from({ length: 6 }, (_, i) => mkAtom(210 + i, mkFile('src/noise-' + i + '.toy'), ['noiseSym' + i]));
    const diags7Files = [
      ...noiseFiles.map((_, i) => ({ path: 'src/consumer.toy', line: 30 + i, names: ['noiseSym' + i], text: 'noise ' + i })),
      { path: 'src/consumer.toy', line: 40, names: ['realProvider'], text: 'missing realProvider' },
    ];
    // Give noiseSym0..5 two files each so unique 1-file realProvider is strictly narrower and wins even when appearing later.
    const dupNoise = noiseFiles.map((a, i) => mkAtom(230 + i, mkFile('src/noise-dup-' + i + '.toy'), ['noiseSym' + i]));
    const blamed7 = blameCulprit([culprit2], new Set([culprit2]), [culprit2, validProvider, ...noiseFiles, ...dupNoise], diags7Files, () => null, 6);
    expect(blamed7).toBeGreaterThan(0);
    expect(culprit2.needs.has(validProvider)).toBe(true);

    // Subcase B: end-to-end 2-file / 7-atom verification with cascading errors and 0 fixers:
    // valid provider src/provider.toy must NEVER be deferred/dropped while broken consumer chunk is deferred.
    const { repo, state, tools } = newRepo();
    const pad = Array.from({ length: 5 }, (_, i) => '// gap ' + i).join('\n');
    const baseConsumerLines: string[] = [];
    const headConsumerLines: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      baseConsumerLines.push('fn c' + i + '() { return ' + i + '; }');
      if (i === 0) headConsumerLines.push('fn c0() { return validProvider() + needLate6(); }');
      else if (i === 5) headConsumerLines.push('fn needLate6() { return 6; }');
      else headConsumerLines.push('fn c' + i + '() { return ' + (100 + i) + '; }');
      if (i < 5) {
        if (i === 2) {
          baseConsumerLines.push(pad, '// use validProvider(c0())', 'const keepRef = validProvider;', pad);
          headConsumerLines.push(pad, '// use validProvider(c0())', 'const keepRef = validProvider;', pad);
        } else {
          baseConsumerLines.push(pad);
          headConsumerLines.push(pad);
        }
      }
    }
    write(repo, 'src/provider.toy', 'export fn validProvider() { return 0; }\n');
    write(repo, 'src/consumer.toy', baseConsumerLines.join('\n') + '\n');
    write(tools, 'cascade-edges.mjs', [
      "console.log(JSON.stringify({ from: { path: 'src/consumer.toy', line: 1 }, to: { path: 'src/provider.toy', line: 1 }, kind: 'value' }));",
    ].join('\n'));
    write(tools, 'cascade-verify.mjs', [
      "import fs from 'node:fs';",
      "const consumer = fs.readFileSync('src/consumer.toy', 'utf8');",
      "const lines = consumer.split(/\\r?\\n/);",
      "const keepLine = lines.findIndex((l) => l.includes('const keepRef = validProvider;')) + 1;",
      "if (consumer.includes('needLate6()') && !consumer.includes('fn needLate6()')) {",
      "  console.error('src/consumer.toy:1:1: error: unresolved call in consumer chunk');",
      "  console.error('src/consumer.toy:' + keepLine + ':1: error: cascading type failure on validProvider');",
      "  console.error('src/provider.toy:1:1: error: cascading diagnostic from consumer failure');",
      '  process.exit(1);',
      '}',
      'process.exit(0);',
    ].join('\n'));
    writeConfig(repo, {
      limits: { cap_source_lines: 4, line_count_mode: 'added' },
      commands: {
        edges_cmd: { argv: [BUN, path.join(tools, 'cascade-edges.mjs')] },
        verify_cmd: { argv: [BUN, path.join(tools, 'cascade-verify.mjs')] },
      },
    });
    const mergeBase = commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/provider.toy', 'export fn validProvider() { return 42; }\n');
    write(repo, 'src/consumer.toy', headConsumerLines.join('\n') + '\n');
    const trunkSha = commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const r = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--json']);
    expect(r.status).toBe(0);
    const plan = r.json().result!;
    expect(plan.plan_status).toBe('verified');
    expect(plan.slices[0]!.files).toContain('src/provider.toy');
    const providerDrops = (plan.verify?.repairs ?? []).filter(
      (rep: { action: string; items: string[] }) => (rep.action === 'defer' || rep.action === 'bisect_defer') && rep.items.includes('src/provider.toy'),
    );
    expect(providerDrops).toEqual([]);
    const trees = landSlices(repo, mergeBase, trunkSha, plan.slices);
    expect(trees[trees.length - 1]).toBe(git(repo, ['rev-parse', trunkSha + '^{tree}']));
  });

  test('emits only real existing graph edges in oversized-cycle cycle_break hints (4-file repro)', () => {
    const { repo, state, tools } = newRepo();
    // 4-file cycle: a -> c -> b -> d -> a. Note that a -> b DOES NOT EXIST in the graph!
    const realEdges: Array<[string, string]> = [
      ['src/a.toy', 'src/c.toy'],
      ['src/c.toy', 'src/b.toy'],
      ['src/b.toy', 'src/d.toy'],
      ['src/d.toy', 'src/a.toy'],
    ];
    const realEdgeSet = new Set(realEdges.map(([f, t]) => f + '->' + t));
    write(
      tools,
      'four-file-cycle.mjs',
      realEdges
        .map(([f, t]) => 'console.log(JSON.stringify({ from: { path: ' + JSON.stringify(f) + ' }, to: { path: ' + JSON.stringify(t) + " }, kind: 'value' }));")
        .join('\n') + '\n',
    );
    write(tools, 'pass.mjs', 'process.exit(0);\n');
    write(repo, 'src/keep.toy', 'keep\n');
    writeConfig(repo, {
      limits: { cap_source_lines: 4 },
      commands: {
        edges_cmd: { argv: [BUN, path.join(tools, 'four-file-cycle.mjs')] },
        verify_cmd: { argv: [BUN, path.join(tools, 'pass.mjs')] },
      },
    });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    // Newly added 2-line files stay whole under the whole-new-file rule, so each is 1 atom.
    for (const name of ['a', 'b', 'c', 'd']) {
      write(repo, 'src/' + name + '.toy', name + '1a\n' + name + '1b\n');
    }
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    for (const extraArgs of [[], ['--verify']]) {
      const r = runPort(repo, state, ['plan', '--trust', 'worktree', ...extraArgs, '--allow-repo-commands', '--json']);
      expect(r.status).not.toBe(0);
      expect(r.json().error?.code).toBe('PORT_SLICE_SCC_OVERSIZED');
      const sccs = r.json().result?.oversized_sccs ?? [];
      expect(sccs.length).toBe(1);
      expect(sccs[0]!.members).toEqual(['src/a.toy', 'src/b.toy', 'src/c.toy', 'src/d.toy']);
      const hint = sccs[0]!.cycle_break;
      expect(realEdgeSet.has(hint.from + '->' + hint.to)).toBe(true);
    }

    // Also verify refined chunk-level oversized SCC emits an edge whose file pair exists in realEdgeSet (never a#chunk-1 -> a#chunk-2 or a -> b).
    const repo2 = newRepo();
    write(
      repo2.tools,
      'four-file-cycle.mjs',
      realEdges
        .map(([f, t]) => 'console.log(JSON.stringify({ from: { path: ' + JSON.stringify(f) + ' }, to: { path: ' + JSON.stringify(t) + " }, kind: 'value' }));")
        .join('\n') + '\n',
    );
    for (const name of ['a', 'b', 'c', 'd']) write(repo2.repo, 'src/' + name + '.toy', name + '0a\n' + name + '0b\n');
    writeConfig(repo2.repo, {
      limits: { cap_source_lines: 4 },
      commands: { edges_cmd: { argv: [BUN, path.join(repo2.tools, 'four-file-cycle.mjs')] } },
    });
    commitAll(repo2.repo, 'base');
    git(repo2.repo, ['checkout', '-q', '-b', 'trunk']);
    for (const name of ['a', 'b', 'c', 'd']) write(repo2.repo, 'src/' + name + '.toy', name + '1a\n' + name + '1b\n');
    commitAll(repo2.repo, 'trunk');
    git(repo2.repo, ['checkout', '-q', 'main']);

    const rRefined = runPort(repo2.repo, repo2.state, ['plan', '--trust', 'worktree', '--allow-repo-commands', '--json']);
    expect(rRefined.status).not.toBe(0);
    expect(rRefined.json().error?.code).toBe('PORT_SLICE_SCC_OVERSIZED');
    const hint2 = rRefined.json().result!.oversized_sccs[0]!.cycle_break;
    const fileOf = (k: string) => k.replace(/#chunk-.*$/, '');
    expect(realEdgeSet.has(fileOf(hint2.from) + '->' + fileOf(hint2.to))).toBe(true);
  });

  test.skipIf(process.platform === 'win32')(
    'edges_cmd plan blocks unsafe CI events before worktree checkout and suppresses post-checkout hooks across all scratch git ops',
    () => {
      const { repo, state, tools } = newRepo();
      const sentinel = path.join(makeTempDir('gstack-port-hook-sentinel-'), 'hook-ran');
      const hooksDir = makeTempDir('gstack-port-hooks-');
      fs.writeFileSync(
        path.join(hooksDir, 'post-checkout'),
        `#!/bin/sh\necho ran > "${sentinel.replace(/\\/g, '/')}"\n`,
        { mode: 0o755 },
      );
      write(tools, 'empty-edges.mjs', "process.stdout.write('');\n");
      write(tools, 'pass.mjs', 'process.exit(0);\n');
      write(repo, 'src/a.toy', 'a0\n');
      write(repo, 'docs/notes.txt', 'note0\n');
      writeConfig(repo, {
        paths: { port_paths: ['src/**'] },
        limits: { cap_source_lines: 10 },
        commands: {
          edges_cmd: { argv: [BUN, path.join(tools, 'empty-edges.mjs')] },
          verify_cmd: { argv: [BUN, path.join(tools, 'pass.mjs')] },
        },
      });
      commitAll(repo, 'base');
      git(repo, ['checkout', '-q', '-b', 'trunk']);
      write(repo, 'src/a.toy', 'a1\n');
      write(repo, 'docs/notes.txt', 'note1\n');
      commitAll(repo, 'trunk');
      git(repo, ['checkout', '-q', 'main']);
      git(repo, ['config', 'core.hooksPath', hooksDir]);

      // Unsafe CI event must fail before creating worktrees or checking out candidate paths.
      const unsafeRes = runPort(
        repo,
        state,
        ['plan', '--trust', 'worktree', '--allow-repo-commands', '--json'],
        { GITHUB_EVENT_NAME: 'pull_request_target' },
      );
      expect(unsafeRes.status).not.toBe(0);
      expect(unsafeRes.json().error?.code).toBe('PORT_UNSAFE_CI_EVENT');
      expect(fs.existsSync(sentinel)).toBe(false);

      // Normal draft and verified runs exercise buildScopedTargetTree + materializeAtoms + replayVerified without firing hooks.
      const draftRes = runPort(repo, state, ['plan', '--trust', 'worktree', '--allow-repo-commands', '--json']);
      expect(draftRes.status).toBe(0);
      expect(fs.existsSync(sentinel)).toBe(false);

      const verifyRes = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--json']);
      expect(verifyRes.status).toBe(0);
      expect(fs.existsSync(sentinel)).toBe(false);
    },
  );

  test('failsInVerifyScope attributes compiler errors in paths with spaces instead of dropping them', () => {
    const baseRes = {
      argv: ['tsc', '--noEmit'],
      exitCode: 2,
      signalCode: null,
      timedOut: false,
      outputCapExceeded: false,
      durationMs: 10,
      stdoutRaw: Buffer.alloc(0),
      stderrRaw: Buffer.alloc(0),
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutRedacted: '',
      stderrRedacted: '',
    };
    const known = new Set(['src/my module.ts', 'src/my module.go', 'src/my module.rs', 'legacy/old.ts', 'legacy/my old.ts']);
    const common = {
      verifyScope: 'port_paths' as const,
      verifyCmd: { argv: ['tsc', '--noEmit'] },
      res: baseRes,
      worktreeDir: '/tmp/wt',
      resolve: (p: string) => (known.has(p) ? p : null),
      diagnosticPaths: [] as string[],
      isCounted: (p: string) => p.startsWith('src/'),
    };
    // In-scope path with spaces alongside out-of-scope error must fail closed.
    expect(
      failsInVerifyScope({
        ...common,
        output: "src/my module.ts(3,1): error TS2304: Cannot find name 'x'.\nlegacy/old.ts(1,1): error TS2304: Cannot find name 'y'.\n",
      }),
    ).toBe(true);
    // Colon-formatted and Rust arrow-formatted error paths with spaces must also resolve.
    expect(
      failsInVerifyScope({
        ...common,
        output: 'src/my module.go:4:2: error: undefined symbol\nlegacy/old.ts(1,1): error TS2304: old\n',
      }),
    ).toBe(true);
    expect(
      failsInVerifyScope({
        ...common,
        output: 'error[E0425]: cannot find value\n  --> src/my module.rs:4:2\nlegacy/old.ts(1,1): error TS2304: old\n',
      }),
    ).toBe(true);
    // Unresolvable path with spaces alongside out-of-scope error must fail closed.
    expect(
      failsInVerifyScope({
        ...common,
        output: "src/missing file.ts(1,1): error TS2304: missing\nlegacy/old.ts(1,1): error TS2304: old\n",
      }),
    ).toBe(true);
    // Pure out-of-scope error in a path with spaces remains filtered out.
    expect(
      failsInVerifyScope({
        ...common,
        output: "legacy/my old.ts(1,1): error TS2304: out of scope\n",
      }),
    ).toBe(false);
  });

  test('projectExactEdges ignores relaxed one-way edges by exact atom pair, preserving unrelated member edges between the same files', () => {
    const mkFile = (p: string): AtomFile => {
      const h0 = { id: 0, oldText: 'alpha\n', newText: 'alpha1\n', lines: 1 };
      const h1 = { id: 1, oldText: 'beta\n', newText: 'beta1\n', lines: 1 };
      const hf: NonNullable<AtomFile['hf']> = {
        path: p,
        oldMode: '100644',
        newMode: '100644',
        oidLength: 40,
        segs: [{ hunk: h0 }, { hunk: h1 }],
        hunks: [h0, h1],
        landed: new Set<number>(),
      };
      return {
        path: p,
        entry: { path: p, status: 'M', oldMode: '100644', newMode: '100644', oldOid: 'a', newOid: 'b', added: 2, deleted: 2, binary: false, symlink: false },
        info: { counted: true, lines: 2, excluded: 0, strict: false, strictReasons: [] },
        hf,
        regionOf: [0, 1],
        glued: [false, false],
        scopeOf: ['alpha', 'beta'],
        spans: [],
        baseNames: new Set(['alpha', 'beta']),
        headNames: new Set(['alpha1', 'beta1']),
        words: new Set(['alpha1', 'beta1']),
        key: p,
        unit: 2,
        rank: 0,
        syms: [
          { defs: new Set(['alpha']), locals: new Set(), oldDefs: new Set(), oldLocals: new Set(), signatures: new Set(), implMembers: new Set(), tokens: new Set(['alpha1']) },
          { defs: new Set(['beta']), locals: new Set(), oldDefs: new Set(), oldLocals: new Set(), signatures: new Set(), implMembers: new Set(), tokens: new Set(['beta1']) },
        ],
      };
    };
    const mkAtom = (file: AtomFile, id: number, chunkId: number): Atom => ({
      id,
      file,
      kind: 'chunks',
      chunks: [chunkId],
      level: 1,
      lines: 1,
      defs: new Set([chunkId === 0 ? 'alpha' : 'beta']),
      locals: new Set(),
      oldDefs: new Set(),
      oldLocals: new Set(),
      needs: new Map(),
      blockedUntil: 0,
      blocks: 0,
    });
    const fIface = mkFile('src/iface.toy');
    const fImpl = mkFile('src/impl.toy');
    const a1 = mkAtom(fIface, 1, 0);
    const a2 = mkAtom(fIface, 2, 1);
    const b1 = mkAtom(fImpl, 3, 0);
    const b2 = mkAtom(fImpl, 4, 1);
    const rawEdges = [
      { from: { path: 'src/impl.toy', line: 1 }, to: { path: 'src/iface.toy', line: 1 }, kind: 'implements' as const },
      { from: { path: 'src/impl.toy', line: 2 }, to: { path: 'src/iface.toy', line: 2 }, kind: 'type' as const },
    ];
    const ignored = new Set([b1.id + '->' + a1.id]);
    const { edges } = projectExactEdges([a1, a2, b1, b2], rawEdges, ignored);
    expect(edges.get(b1)?.has(a1) ?? false).toBe(false);
    expect(edges.get(b2)?.has(a2) ?? false).toBe(true);
  });

  test('verified mode keeps existing --write destination untouched when an independent slice exists alongside an oversized SCC', () => {
    const { repo, state, tools } = newRepo();
    write(tools, 'cycle-edges.mjs', [
      "console.log(JSON.stringify({ from: { path: 'src/x.toy' }, to: { path: 'src/y.toy' }, kind: 'co_land', bidirectional: true }));",
    ].join('\n'));
    write(tools, 'pass.mjs', 'process.exit(0);\n');
    write(repo, 'src/indep.toy', 'i0\n');
    write(repo, 'src/x.toy', 'x0\n');
    write(repo, 'src/y.toy', 'y0\n');
    writeConfig(repo, {
      limits: { cap_source_lines: 4 },
      commands: {
        edges_cmd: { argv: [BUN, path.join(tools, 'cycle-edges.mjs')] },
        verify_cmd: { argv: [BUN, path.join(tools, 'pass.mjs')] },
      },
    });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/indep.toy', 'i1\n');
    write(repo, 'src/x.toy', 'x1a\nx1b\nx1c\n');
    write(repo, 'src/y.toy', 'y1a\ny1b\ny1c\n');
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const sentinel = '{"keep":"prior-valid-plan"}\n';
    const existingOut = path.join(state, 'existing-with-indep.json');
    fs.writeFileSync(existingOut, sentinel);

    const r = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--write', existingOut, '--json']);
    expect(r.status).not.toBe(0);
    expect(r.json().error?.code).toBe('PORT_SLICE_SCC_OVERSIZED');
    expect(fs.readFileSync(existingOut, 'utf8')).toBe(sentinel);
  });

  test('cutChunks keeps multiline single-quoted literals indivisible without gluing apostrophes', () => {
    const shellScript = "MSG='line one\nline two\nline three'\n";
    const cut = cutChunks('', shellScript, 'added');
    expect(cut.hunks.length).toBe(1);
    expect(statementChunks(shellScript)).toEqual([shellScript]);

    const sqlQuery = "SELECT 'alpha\nbeta'\nFROM items;\n";
    const sqlChunks = statementChunks(sqlQuery);
    expect(sqlChunks[0]).toBe("SELECT 'alpha\nbeta'\n");
    expect(cutChunks('', sqlQuery, 'added').hunks[0]!.newText).toBe("SELECT 'alpha\nbeta'\n");

    const withCommentApostrophe = "// don't merge these two statements\nconst first = 1;\nconst second = 2;\n";
    expect(statementChunks(withCommentApostrophe).length).toBeGreaterThanOrEqual(2);
  });

  test('blameCulprit keeps direct pending-file fixers past maxFiles=6 for wide interface changes and caps runaway failures past 30 files', () => {
    const mkDirectAtom = (idx: number): Atom => {
      const p = 'src/impl' + String(idx).padStart(2, '0') + '.toy';
      const f: AtomFile = {
        path: p,
        entry: { path: p, status: 'M', oldMode: '100644', newMode: '100644', oldOid: 'a', newOid: 'b', added: 1, deleted: 0, binary: false, symlink: false },
        info: { counted: true, lines: 1, excluded: 0, strict: false, strictReasons: [] },
        hf: null,
        regionOf: [],
        glued: [],
        scopeOf: [],
        spans: [],
        baseNames: new Set(),
        headNames: new Set(),
        words: new Set(),
        key: p,
        unit: 2,
        rank: idx,
        syms: [],
      };
      return {
        id: idx + 1,
        file: f,
        kind: 'file',
        chunks: [],
        level: 0,
        lines: 1,
        defs: new Set(['impl_' + idx]),
        locals: new Set(),
        oldDefs: new Set(),
        oldLocals: new Set(),
        needs: new Map(),
        blockedUntil: 0,
        blocks: 0,
      };
    };

    const runCase = (count: number) => {
      const culprit = mkDirectAtom(0);
      const pending = Array.from({ length: count }, (_, i) => mkDirectAtom(i + 1));
      const byPath = new Map(pending.map((a) => [a.file.path, a]));
      const found = pending.map((a) => ({ path: a.file.path, line: 1, names: ['ping'], text: 'missing ping' }));
      const added = blameCulprit([culprit], new Set([culprit]), [culprit, ...pending], found, (d) => byPath.get(d.path) ?? null, 6);
      return { added, needs: culprit.needs.size };
    };

    // 10 distinct implementing files (> maxFiles=6) must all be retained.
    expect(runCase(10)).toEqual({ added: 10, needs: 10 });
    // 35 distinct files (> widespread ceiling 30) must not over-constrain the culprit.
    expect(runCase(35)).toEqual({ added: 0, needs: 0 });
  });

  test('PR 3 planner modules stay 100% language-, tool-, and repository-agnostic', () => {
    const mods = ['text-cut', 'edges-cmd', 'verify-read', 'verify-atoms', 'verify-slices', 'verify-edges', 'verify-edges-repair'];
    const forbidden = /\b(?:tsc|tsgo|cargo|rustc|typescript|javascript|python|golang|node_modules)\b|\.(?:tsx?|jsx?|rs|py|go)['"`/)]/i;
    for (const mod of mods) {
      const source = fs.readFileSync(path.join(ROOT, 'lib', 'port', mod + '.ts'), 'utf8').replace(/^import .*$/gm, '');
      expect({ mod, hit: forbidden.exec(source)?.[0] ?? null }).toEqual({ mod, hit: null });
    }
  });
});
