/**
 * GST-4288 (docs/pregate.md#macos-scope): free-tests.yml skips macos-named-regressions on a pull request that reaches
 * none of its tests or inputs. The classifier runs the job on any doubt, the workflow skips it only on the docs-scope
 * job's explicit run_macos=false, the aggregate refuses every other skip, and a run that skipped it never records
 * macOS in its tested tree or stands in for a main push.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { classifyMacosScope, decideMacosScope, macosClosure, MACOS_ALWAYS_RUN, MACOS_ENTRY_POINTS, MACOS_LANE, MACOS_SCOPE_MAX_FILES } from '../lib/macos-scope';
import { matchesAny } from '../lib/ship-policy';
import { discoverLanes } from '../lib/pregate/workflows';
import { LAST_STEPS, NO_MACOS_STEP, watchVerdict } from '../scripts/free-tests-watch';
import { verifyRun, type ApiJob, type RunDeps, type RunProfile } from '../lib/run-evidence';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin', 'gstack-macos-scope');
const ENV = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test' };
const WORKFLOW = [
  'name: Free Tests', 'on: [pull_request]', 'jobs:',
  '  macos-named-regressions:', '    runs-on: macos-latest', '    steps:', '      - run: bun test test/mac.test.ts',
  '  linux:', '    runs-on: ubuntu-24.04', '    steps:', '      - run: bun test test/other.test.ts', '',
].join('\n');
const SEED: Record<string, string> = {
  '.github/workflows/free-tests.yml': WORKFLOW,
  '.gstack/pregate.json': JSON.stringify({ dependencies: { 'lib/declared.ts': ['test/mac.test.ts'] } }),
  'test/mac.test.ts': "import { used } from '../lib/used';\nimport type { Shape } from '../lib/shape';\nimport { helper } from './helpers/direct';\nconst tool = 'bin/tool';\nexport const all = [used, helper, tool] as unknown as Shape;\n",
  'test/other.test.ts': "import { x } from '../lib/unrelated';\nexport const y = x;\n",
  'test/helpers/direct.ts': "import { rows } from './table-data';\nexport const helper = ['bin/helper-tool', rows.length];\n",
  'test/helpers/table-data.ts': "export const rows = ['lib/unrelated.ts', 'lib/also-unrelated.ts'];\n",
  'lib/used.ts': "import { deep } from './deep';\nexport const used = deep;\n",
  'lib/deep.ts': 'export const deep = 1;\n',
  'lib/shape.ts': 'export interface Shape { a: number }\n',
  'lib/unrelated.ts': 'export const x = 1;\n',
  'lib/also-unrelated.ts': 'export const z = 1;\n',
  'lib/declared.ts': 'export const d = 1;\n',
  'lib/shell-helper.sh': 'echo helper\n',
  'bin/tool': '#!/usr/bin/env bash\nHELPER="lib/shell-helper.sh"\necho "$HELPER"\nbash scripts/unquoted.sh\n. "$ROOT/lib/rooted.sh"\n. "$(dirname "$0")/sibling.sh"\n# lib/commented.sh\necho "see docs/guide.md"\n',
  'scripts/unquoted.sh': 'echo unquoted\n',
  'lib/rooted.sh': 'echo rooted\n',
  'bin/sibling.sh': 'echo sibling\n',
  'lib/commented.sh': 'echo commented\n',
  'bin/helper-tool': '#!/usr/bin/env bash\necho ok\n',
  'docs/guide.md': '# Guide\n',
};

function fixture(): { repo: string; git: (...args: string[]) => string; write: (f: string, text: string) => void; commit: () => string } {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'macos-scope-'));
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', env: ENV, timeout: 30_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const write = (f: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), text); };
  const commit = () => { git('add', '-A'); git('commit', '-q', '--allow-empty', '-m', 'change'); return git('rev-parse', 'HEAD'); };
  git('init', '-q', '-b', 'main');
  for (const [f, text] of Object.entries(SEED)) write(f, text);
  commit();
  return { repo, git, write, commit };
}

/** The verdict for one change on a fresh fixture, base = the seed commit, head = the change. */
function judge(change: (f: ReturnType<typeof fixture>) => void) {
  const f = fixture();
  try {
    const base = f.git('rev-parse', 'HEAD');
    change(f);
    f.commit();
    return classifyMacosScope({ root: f.repo, base, head: 'HEAD' });
  } finally { fs.rmSync(f.repo, { recursive: true, force: true }); }
}
const edit = (file: string) => (f: ReturnType<typeof fixture>) => f.write(file, `${fs.readFileSync(path.join(f.repo, file), 'utf8')}// changed\n`);

describe('classifyMacosScope on a fixture repository', () => {
  test('a file only the Linux suite reaches skips the job', () => {
    expect(judge(edit('lib/unrelated.ts'))).toMatchObject({ run: false, files: 1, tests: [] });
  });
  test('a path named only in a data table that a helper imports, a type-only import and a new unreferenced file skip it', () => {
    expect(judge(edit('lib/also-unrelated.ts')).run).toBe(false);
    expect(judge(edit('lib/shape.ts')).run).toBe(false);
    expect(judge(f => f.write('lib/brand-new.ts', 'export const n = 1;\n')).run).toBe(false);
  });
  test('a runtime import a macOS test reaches, at any depth, runs the job and names the chain', () => {
    const v = judge(edit('lib/deep.ts'));
    expect(v).toMatchObject({ run: true, tests: ['test/mac.test.ts'] });
    expect(v.reason).toContain('lib/deep.ts reaches the macOS job: test/mac.test.ts -> lib/used.ts -> lib/deep.ts');
  });
  test('the macOS test itself, a bin it names, a script that bin names, a bin its direct helper names and a declared dependency run it', () => {
    for (const file of ['test/mac.test.ts', 'bin/tool', 'lib/shell-helper.sh', 'bin/helper-tool', 'test/helpers/direct.ts', 'lib/declared.ts']) expect([file, judge(edit(file)).run]).toEqual([file, true]);
  });
  test('an unquoted, $VAR/- or $(dirname "$0")/-prefixed path a reached shell script runs is reached; one only in a comment is not', () => {
    for (const file of ['scripts/unquoted.sh', 'lib/rooted.sh', 'bin/sibling.sh']) expect([file, judge(edit(file)).reason]).toEqual([file, `${file} reaches the macOS job: test/mac.test.ts -> bin/tool -> ${file}`]);
    expect(judge(edit('lib/commented.sh')).run).toBe(false);
  });
  test('a deleted or renamed-away file a macOS test reached runs it', () => {
    expect(judge(f => f.git('rm', '-q', 'lib/deep.ts')).run).toBe(true);
    expect(judge(f => { f.git('mv', 'lib/deep.ts', 'lib/deeper.ts'); f.write('lib/used.ts', "import { deep } from './deeper';\nexport const used = deep;\n"); }).run).toBe(true);
  });
  test('the workflow, install inputs and browse/ always run it', () => {
    for (const file of ['.github/workflows/free-tests.yml', 'package.json', 'bun.lock', 'setup', 'browse/src/x.ts', 'bin/gstack-codex-probe', 'lib/macos-scope.ts', 'bunfig.toml', 'test-setup.ts', 'review/SKILL.md', 'review/SKILL.md.tmpl', 'scripts/resolvers/new-thing.ts']) {
      const v = judge(f => f.write(file, 'x\n'));
      expect([file, v.run, v.reason]).toEqual([file, true, `${file} always runs the macOS job`]);
    }
  });
  test('an empty diff, more than the path cap, a head that is not checked out, an unknown base and an invalid base policy run it', () => {
    expect(judge(() => {})).toMatchObject({ run: true, reason: 'the diff is empty' });
    expect(judge(f => { for (let i = 0; i <= MACOS_SCOPE_MAX_FILES; i++) f.write(`docs/n${i}.md`, `${i}\n`); }).reason).toBe(`${MACOS_SCOPE_MAX_FILES + 1} changed paths, over ${MACOS_SCOPE_MAX_FILES}`);
    const f = fixture();
    try {
      const seed = f.git('rev-parse', 'HEAD');
      edit('lib/unrelated.ts')(f);
      f.commit();
      expect(classifyMacosScope({ root: f.repo, base: seed, head: seed }).reason).toBe(`${seed} is not the checked-out commit, whose files the closure reads`);
      expect(classifyMacosScope({ root: f.repo, base: 'no-such-ref', head: 'HEAD' }).run).toBe(true);
      expect(classifyMacosScope({ root: path.join(f.repo, 'missing'), base: seed, head: 'HEAD' }).run).toBe(true);
      f.write('.gstack/pregate.json', '{ not json');
      const broken = f.commit();
      edit('lib/unrelated.ts')(f);
      f.commit();
      expect(classifyMacosScope({ root: f.repo, base: broken, head: 'HEAD' })).toMatchObject({ run: true, reason: expect.stringContaining(`${broken}:.gstack/pregate.json is invalid`) });
    } finally { fs.rmSync(f.repo, { recursive: true, force: true }); }
  });
  test('a workflow whose macOS job names no test files runs it', () => {
    const f = fixture();
    try {
      f.write('.github/workflows/free-tests.yml', WORKFLOW.replace('bun test test/mac.test.ts', 'echo none'));
      expect(decideMacosScope(f.repo, [{ status: 'M', path: 'lib/unrelated.ts', mode: '100644', oldMode: '100644' }])).toMatchObject({ run: true, reason: `${MACOS_LANE} names no test files in the workflow` });
    } finally { fs.rmSync(f.repo, { recursive: true, force: true }); }
  });
});

describe('bin/gstack-macos-scope', () => {
  const cli = (repo: string, base: string, event: string) => {
    const out = path.join(repo, '.git', 'gh-output');
    fs.writeFileSync(out, '');
    const r = spawnSync(process.execPath, [...bunIsolationArgs(), BIN, '--repo', repo, '--base', base, '--head', 'HEAD', '--github-output', out], { encoding: 'utf8', env: { ...ENV, GITHUB_EVENT_NAME: event }, timeout: 60_000 });
    return { status: r.status, stdout: r.stdout, output: fs.readFileSync(out, 'utf8') };
  };
  test('writes run_macos once: false only for a pull_request it skips, true for a push, a dispatch, a run or an error', () => {
    const f = fixture();
    try {
      const seed = f.git('rev-parse', 'HEAD');
      edit('lib/unrelated.ts')(f);
      f.commit();
      expect(cli(f.repo, seed, 'pull_request')).toMatchObject({ status: 1, output: 'run_macos=false\n', stdout: expect.stringContaining('MACOS_SCOPE: skip (1 file(s); ') });
      for (const event of ['push', 'workflow_dispatch', '']) expect(cli(f.repo, seed, event)).toMatchObject({ status: 0, output: 'run_macos=true\n' });
      expect(cli(f.repo, 'no-such-ref', 'pull_request')).toMatchObject({ status: 0, output: 'run_macos=true\n' });
      edit('lib/deep.ts')(f);
      f.commit();
      expect(cli(f.repo, seed, 'pull_request')).toMatchObject({ status: 0, output: 'run_macos=true\n', stdout: expect.stringContaining('MACOS_SCOPE: run (2 file(s); lib/deep.ts reaches the macOS job') });
    } finally { fs.rmSync(f.repo, { recursive: true, force: true }); }
  });
});

describe('the real macOS lane', () => {
  const lane = discoverLanes(ROOT, 'linux').find(l => l.id === MACOS_LANE)!;
  test('names its 20 test files, all tracked', () => {
    expect(lane.tier).toBe('platform');
    expect(lane.testFiles).toHaveLength(20);
    for (const f of lane.testFiles) expect([f, fs.existsSync(path.join(ROOT, f))]).toEqual([f, true]);
  });
  test('reaches every test file, the job\'s entry points, the helpers the tests import and the bins and libraries they drive', () => {
    const c = macosClosure(ROOT, [...lane.testFiles, ...MACOS_ENTRY_POINTS]);
    const want = [...lane.testFiles, ...MACOS_ENTRY_POINTS, 'test/helpers/codex-probe-sourcing.ts', 'test/helpers/fs-caps.ts', 'scripts/resolvers/constants.ts', 'bin/gstack-redact', 'lib/redact-engine.ts', 'bin/gstack-state-root.sh', 'bin/gstack-memory-ingest.ts', 'bin/gstack-capy-install', 'bin/gstack-node-runtime.sh'];
    for (const f of want) expect([f, c.files.has(f)]).toEqual([f, true]);
    expect(c.prefixes).toContain('browse/src');
  });
  test('every tracked file scripts/build.sh names outside a comment is reached or always runs the job', () => {
    const c = macosClosure(ROOT, [...lane.testFiles, ...MACOS_ENTRY_POINTS]);
    const candidates = [...fs.readFileSync(path.join(ROOT, 'scripts/build.sh'), 'utf8').replace(/^\s*#.*$/gm, '').replace(/\$\{?ROOT\}?\//g, '').matchAll(/[\w.@+-]+(?:\/[\w.@+-]+)+/g)].map(m => m[0]).filter(p => !p.endsWith('.md'));
    const tracked = new Set((spawnSync('git', ['ls-files', '-z', '--', ...candidates], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 }).stdout ?? '').split('\0'));
    const named = candidates.filter(p => tracked.has(p));
    expect(named).toEqual(expect.arrayContaining(['bin/gstack-host-renders.sh', 'scripts/write-version-files.sh', 'design/src/cli.ts', 'make-pdf/src/cli.ts', 'bin/gstack-global-discover.ts']));
    for (const p of named) expect([p, c.files.has(p) || matchesAny(MACOS_ALWAYS_RUN, p)]).toEqual([p, true]);
  });
  test('bun\'s test preload and the skill files and resolvers the zsh and probe tests walk run the job, added files included', () => {
    for (const p of ['bunfig.toml', 'test-setup.ts', 'review/SKILL.md', 'office-hours/SKILL.md.tmpl', 'scripts/resolvers/design-checklist.ts', 'scripts/resolvers/new-thing.ts']) {
      expect([p, decideMacosScope(ROOT, [{ status: 'M', path: p, mode: '100644', oldMode: '100644' }]).run]).toEqual([p, true]);
    }
  });
  test('every always-run glob names a tracked file', () => {
    for (const glob of MACOS_ALWAYS_RUN) {
      const tracked = (spawnSync('git', ['ls-files', '-z', '--', `:(glob)${glob}`], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 }).stdout ?? '').split('\0').filter(Boolean);
      expect([glob, tracked.some(f => matchesAny([glob], f))]).toEqual([glob, true]);
    }
  });
});

const free = (Bun.YAML.parse(fs.readFileSync(path.join(ROOT, '.github/workflows/free-tests.yml'), 'utf8')) as any).jobs as Record<string, any>;

describe('free-tests.yml wiring', () => {
  test('the docs-scope job runs the base branch classifier after the docs-scope action and runs the job when it is missing', () => {
    const steps = free['docs-scope'].steps as any[];
    const at = steps.findIndex(s => s.id === 'macos');
    expect(at).toBeGreaterThan(steps.findIndex(s => s.uses === './.github/actions/docs-scope'));
    expect(free['docs-scope'].outputs.run_macos).toBe('${{ steps.macos.outputs.run_macos }}');
    const run: string = steps[at].run;
    expect(run).toContain('bun --no-env-file --config=/dev/null .docs-scope-base/bin/gstack-macos-scope --repo "$GITHUB_WORKSPACE" --base HEAD^1 --head HEAD --github-output "$GITHUB_OUTPUT"');
    expect(run).toContain("if [ ! -f .docs-scope-base/bin/gstack-macos-scope ]; then");
    expect(run).toContain("echo 'run_macos=true'");
    expect(run.trimEnd().endsWith('exit 0')).toBe(true);
  });

  test('macos-named-regressions skips only when docs-scope succeeded and said run_macos=false; no other job reads it', () => {
    const cond = (free['macos-named-regressions'].if as string).replace(/^\$\{\{\s*|\s*\}\}$/g, '');
    const runs = (docsScope: string, runMacos: string, docsOnly = 'false') => new Function(`return (${cond
      .replace('!cancelled()', 'true').replace(/needs\.reuse\.result/g, '"skipped"').replace(/needs\.reuse\.outputs\.reused/g, '""')
      .replace(/needs\.docs-scope\.result/g, JSON.stringify(docsScope)).replace(/needs\.docs-scope\.outputs\.docs_only/g, JSON.stringify(docsOnly))
      .replace(/needs\.docs-scope\.outputs\.run_macos/g, JSON.stringify(runMacos))});`)() as boolean;
    expect(runs('success', 'false')).toBe(false);
    expect(runs('success', 'true')).toBe(true);
    expect(runs('success', '')).toBe(true);
    expect(runs('failure', 'false')).toBe(true);
    expect(runs('skipped', '')).toBe(true);
    expect(runs('success', 'true', 'true')).toBe(false);
    for (const [name, job] of Object.entries(free)) {
      if (name === 'macos-named-regressions' || name === 'free-tests') continue;
      expect([name, JSON.stringify(job).includes('run_macos') && name !== 'docs-scope']).toEqual([name, false]);
    }
  });

  test('the aggregate accepts a skipped macOS job only on a pull request whose docs-scope said run_macos=false', () => {
    expect(free['docs-scope'].steps.find((s: any) => s.name === NO_MACOS_STEP).if).toBe("steps.macos.outputs.run_macos == 'false'");
    const steps = (names: readonly string[]) => names.map(name => ({ name, conclusion: 'success' }));
    const go = (over: { event?: string; scope?: string; said?: string[]; macos?: string; typecheck?: string } = {}) => watchVerdict([
      { name: 'docs-scope', status: 'completed', conclusion: over.scope ?? 'success', steps: steps(over.said ?? [NO_MACOS_STEP]) },
      { name: 'free-plan', status: 'completed', conclusion: 'success', steps: steps(LAST_STEPS['free-plan']) },
      { name: 'free-suite (1)', status: 'completed', conclusion: 'success', steps: steps(LAST_STEPS['free-suite']) },
      { name: 'typecheck', status: 'completed', conclusion: over.typecheck ?? 'success', steps: steps(LAST_STEPS.typecheck) },
      { name: 'quick-bun-default', status: 'completed', conclusion: 'success', steps: steps(LAST_STEPS['quick-bun-default']) },
      { name: 'macos-named-regressions', status: 'completed', conclusion: over.macos ?? 'skipped', steps: over.macos === 'success' ? steps(LAST_STEPS['macos-named-regressions']) : [] },
    ], { shards: [1], pullRequest: (over.event ?? 'pull_request') === 'pull_request' });
    expect(go()).toEqual({ state: 'tested', macos: 'skipped' });
    expect(go({ macos: 'success', said: [] })).toEqual({ state: 'tested', macos: 'success' });
    expect(go({ macos: 'success', event: 'push', scope: 'skipped', said: [] })).toEqual({ state: 'tested', macos: 'success' });
    for (const bad of [{ event: 'push' }, { event: 'workflow_dispatch' }, { scope: 'failure' }, { said: [] }, { macos: 'cancelled' }, { macos: 'failure' }, { typecheck: 'skipped' }]) expect([bad, go(bad).state]).toEqual([bad, 'failed']);
  });

  test.skipIf(!Bun.which('bash'))('the tested tree records macOS only when the macOS job succeeded', () => {
    const step = (free['free-tests'].steps as any[]).find(s => String(s.run ?? '').includes('ci-tree-reuse.ts record'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'macos-record-'));
    try {
      fs.writeFileSync(path.join(dir, 'bun'), '#!/usr/bin/env bash\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
      const os_ = (result: string) => {
        const r = spawnSync('bash', ['-e', '-c', step.run], { env: { PATH: `${dir}:${process.env.PATH ?? ''}`, RUNNER_TEMP: dir, MACOS_REGRESSIONS_RESULT: result }, encoding: 'utf8', timeout: 5000 });
        const args = r.stdout.trim().split('\n');
        return args[args.indexOf('--os') + 1];
      };
      expect(os_('success')).toBe('Linux,macOS,Windows');
      expect(os_('skipped')).toBe('Linux,Windows');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('ci-reuse/free-tests lets docs-scope skip the macOS job and declares every file the macOS step reads', () => {
    const p = JSON.parse(fs.readFileSync(path.join(ROOT, '.gstack/pregate.json'), 'utf8')).run_profiles['ci-reuse/free-tests'];
    expect(p.skippable.gate).toBe('docs-scope');
    expect(p.skippable.jobs).toContain('macos-named-regressions');
    expect(p.skippable.scripts).toEqual(expect.arrayContaining(['bin/gstack-macos-scope', 'lib/macos-scope.ts', 'lib/pregate/import-graph.ts', 'lib/pregate/workflows.ts']));
    for (const f of p.skippable.scripts) expect([f, fs.existsSync(path.join(ROOT, f))]).toEqual([f, true]);
  });
});

describe('a pull_request run that skipped the macOS job as evidence', () => {
  const HEAD = 'a'.repeat(40), MERGE = 'b'.repeat(40), TREE = 'c'.repeat(40);
  const profile = JSON.parse(fs.readFileSync(path.join(ROOT, '.gstack/pregate.json'), 'utf8')).run_profiles['ci-reuse/free-tests'] as RunProfile;
  const jobs: ApiJob[] = [...profile.jobs.map(name => ({ name, conclusion: name === 'macos-named-regressions' ? 'skipped' : 'success', completed_at: '2026-11-30T00:20:00Z' })), { name: 'docs-scope', conclusion: 'success', completed_at: '2026-11-30T00:05:00Z' }];
  const deps: RunDeps = {
    run: id => ({ id, run_attempt: 1, status: 'completed', conclusion: 'success', event: 'pull_request', head_sha: HEAD, head_branch: 'feat', path: '.github/workflows/free-tests.yml', created_at: '2026-11-30T00:00:00Z', run_started_at: '2026-11-30T00:00:00Z', updated_at: '2026-11-30T00:21:00Z', repository: { full_name: 'garrytan/gstack' }, head_repository: { full_name: 'garrytan/gstack' } }),
    runsForHead: () => [],
    jobs: () => jobs,
    artifact: id => ({ run_id: id, run_attempt: 1, event: 'pull_request', sha: MERGE, head_sha: HEAD, tree: TREE, os: ['Linux', 'Windows'], files: ['test/a.test.ts'], tests: 3 }),
    commitTree: () => TREE,
  };
  const verify = (unchanged?: () => string | null) => verifyRun(deps, { repo: 'garrytan/gstack', runRef: '7', profileName: 'ci-reuse/free-tests', profile, now: new Date('2026-11-30T01:00:00Z'), ...(unchanged ? { unchanged } : {}) });
  test('a main push never reuses it, so main always runs the macOS job', () => {
    expect(verify()).toMatchObject({ ok: false, reason: 'job_skipped' });
  });
  test('the CI carry accepts it, naming the skipped job, while the gate inputs match the base, and refuses it when they differ', () => {
    expect(verify(() => null)).toMatchObject({ ok: true, evidence: { skipped_jobs: ['macos-named-regressions'], files: ['test/a.test.ts'] } });
    expect(verify(() => 'lib/macos-scope.ts differs from origin/main')).toMatchObject({ ok: false, reason: 'job_skipped' });
  });
});
