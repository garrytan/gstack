/**
 * Which free tests a pull request may leave out: what a traced test touched (scripts/lib/strace-reads.ts), which of that a
 * change reaches (scripts/lib/free-reads.ts), and the plan and the record built on it.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { keptRefs, outdated, pausedBy } from '../scripts/free-reads';
import { carryForward, fileChanges, packFreeReads, passedBefore, testReads, unpackFreeReads, whyItRuns, type FileList, type FreeReads } from '../scripts/lib/free-reads';
import { StraceReads } from '../scripts/lib/strace-reads';
import { createFreeCiPlan, validateFreeCiPlan, verifyFreeCiResults } from '../scripts/test-free-shards';

const ROOT = path.resolve(import.meta.dir, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'free-reads-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const A = 'test/a.test.ts';
const B = 'test/b.test.ts';
const COMMIT = 'a'.repeat(40);
const blob = (n: number) => `100644 ${String(n).repeat(40)}`;
const before: FileList = { [A]: blob(1), [B]: blob(1), 'bin/tool': blob(1), 'lib/one.ts': blob(1), 'lib/two.ts': blob(1), 'docs/page.md': blob(1), 'skill/SKILL.md.tmpl': blob(1), 'package.json': blob(1), 'scripts/test-free-shards.ts': blob(1) };
const record = (over: Partial<FreeReads> = {}): FreeReads => ({
  version: 1, commit: COMMIT, files: before,
  steps: { gen: { touch: ['skill/SKILL.md.tmpl'], list: ['skill'], made: ['.agents/skill/SKILL.md'], needs: [] } },
  tests: { [A]: { touch: [A, 'bin/tool', 'lib/one.ts', 'lib/maybe.ts'], list: ['lib'] }, [B]: { touch: [B, 'lib/two.ts'], list: [], steps: ['gen'] } },
  ...over,
});
/** The test files that run after `change`. */
const runs = (change: Record<string, number | null>, from = record()) => {
  const after = { ...from.files };
  for (const [file, n] of Object.entries(change)) { if (n === null) delete after[file]; else after[file] = blob(n); }
  const { passed, runs: why } = passedBefore(from, [A, B], after);
  expect([...passed.files, ...Object.keys(why)].sort()).toEqual([A, B]);
  return Object.keys(why).sort();
};

describe('a test file is left out only when nothing it read is different', () => {
  test('each kind of change runs the tests it reaches and no other', () => {
    expect(runs({})).toEqual([]);
    expect(runs({ 'docs/page.md': 2 })).toEqual([]);
    expect(runs({ [A]: 2 })).toEqual([A]);
    expect(runs({ 'bin/tool': 2 })).toEqual([A]);
    expect(runs({ 'bin/tool': null })).toEqual([A]);
    // It looked for this file and found none.
    expect(runs({ 'lib/maybe.ts': 2 })).toEqual([A]);
    // It listed the folder, so a new or deleted file changes what it saw; a changed one does not.
    expect(runs({ 'lib/new.txt': 2 })).toEqual([A]);
    expect(runs({ 'lib/two.ts': null })).toEqual([A, B]);
    expect(runs({ 'lib/two.ts': 2 })).toEqual([B]);
    // The source of a generated file it read.
    expect(runs({ 'skill/SKILL.md.tmpl': 2 })).toEqual([B]);
    expect(runs({ 'skill/EXTRA.md': 2 })).toEqual([B]);
  });

  test('a new module that an import would now find first runs the tests that import the old one', () => {
    const from = record({ files: { ...before, 'lib/two/index.ts': blob(1) }, tests: { ...record().tests, [B]: { touch: [B, 'lib/two/index.ts'], list: [] } } });
    expect(runs({ 'lib/two.js': 2 }, from)).toContain(B);
    expect(runs({ 'docs/other.js': 2 }, from)).toEqual([]);
  });

  test('a file that decides how tests run, a pause, a missing trace, a failed one and git history run everything they cover', () => {
    for (const file of ['package.json', 'bun.lock', 'scripts/test-free-shards.ts', 'scripts/lib/free-parts.ts', '.github/workflows/free-tests.yml', 'lib/package.json']) expect([file, runs({ [file]: 2 })]).toEqual([file, [A, B]]);
    expect(runs({}, record({ paused: 'a complete run on main failed: run 7' }))).toEqual([A, B]);
    const tests = record().tests;
    expect(runs({}, record({ tests: { [A]: tests[A]! } }))).toEqual([B]);
    expect(runs({}, record({ tests: { ...tests, [B]: { ...tests[B]!, always: 'it failed while traced' } } }))).toEqual([B]);
    expect(runs({}, record({ tests: { ...tests, [B]: { ...tests[B]!, git: 'history' } } }))).toEqual([B]);
    expect(runs({}, record({ tests: { ...tests, [B]: { ...tests[B]!, steps: ['gone'] } } }))).toEqual([B]);
    const listing = record({ tests: { ...tests, [A]: { touch: [A], list: [], git: 'index' } } });
    expect(runs({ 'docs/page.md': 2 }, listing)).toEqual([]);
    expect(runs({ 'docs/new.md': 2 }, listing)).toEqual([A]);
    const named = record({ tests: { ...tests, [A]: { touch: [A], list: [], git: 'index', except: ['docs', 'README.md'] } } });
    expect(runs({ 'docs/new.md': 2, 'README.md': 2 }, named)).toEqual([]);
    expect(runs({ 'docs2/new.md': 2 }, named)).toEqual([A]);
    expect(whyItRuns('toString', record(), fileChanges(before, before))).toBe('no record');
  });

  test('a record moved to a newer commit drops every test and step the change reached', () => {
    const after = { ...before, 'skill/SKILL.md.tmpl': blob(2), 'docs/page.md': blob(2) };
    const moved = carryForward(record(), 'b'.repeat(40), after, [A, B]);
    expect([moved.commit, Object.keys(moved.tests), Object.keys(moved.steps)]).toEqual(['b'.repeat(40), [A], []]);
    for (const file of ['bun.lock', 'scripts/lib/strace-reads.ts']) expect([file, Object.keys(carryForward(record(), COMMIT, { ...before, [file]: blob(1) }, [A, B]).tests)]).toEqual([file, []]);
    expect(Object.keys(carryForward(record(), COMMIT, before, [B]).tests)).toEqual([B]);
  });

  test('the packed record is the record, and a damaged one is refused', () => {
    expect(unpackFreeReads(packFreeReads(record()))).toEqual(record());
    expect(() => unpackFreeReads(packFreeReads(record({ commit: 'short' })))).toThrow('not a free-reads record');
  });
});

describe('the plan', () => {
  const files = [A, B, 'test/c.test.ts'];
  const plan = (out: string[]) => createFreeCiPlan(files.filter(file => !out.includes(file)), 2, {}, 'rev', 8, 300, true, { passedBefore: { commit: COMMIT, files: out } });
  test('covers every file by a shard or as passed before, never by both or neither', () => {
    expect(() => validateFreeCiPlan(plan([B]), files, 'rev')).not.toThrow();
    expect(() => validateFreeCiPlan(plan([B]), [...files, 'test/new.test.ts'], 'rev')).toThrow('exactly once');
    expect(() => validateFreeCiPlan(plan([B]), files.filter(file => file !== B), 'rev')).toThrow('exactly once');
    const both = createFreeCiPlan(files, 2, {}, 'rev', 8, 300, true, { passedBefore: { commit: COMMIT, files: [B] } });
    expect(() => validateFreeCiPlan(both, files, 'rev')).toThrow('exactly once');
  });
  test('a list changed after planning, or one without its commit, is refused; results of the whole plan are not results of this one', () => {
    const changed = plan([B]);
    expect(() => validateFreeCiPlan({ ...changed, passedBefore: { commit: COMMIT, files: [A] } }, files, 'rev')).toThrow('identity');
    const nowhere = createFreeCiPlan([A, 'test/c.test.ts'], 2, {}, 'rev', 8, 300, true, { passedBefore: { commit: 'main', files: [B] } });
    expect(() => validateFreeCiPlan(nowhere, files, 'rev')).toThrow('without the commit');
    const whole = createFreeCiPlan(files, 2, {}, 'rev', 8);
    const outcome = (shard: number, of: string[]) => ({ shard, files: of, status: 'passed' as const, exitCode: 0, elapsedMs: 1, groupPid: null, failingFiles: [], unattributedFailures: 0, summary: { testsRan: of.length, filesRan: of.length, sawTerminalSummary: of.length > 0 } });
    expect(() => verifyFreeCiResults(changed, changed.shards.map(shard => ({ planId: whole.id, revision: 'rev', outcome: outcome(shard.shard, shard.files), retry: null })))).toThrow('mismatch');
  });
  test('adds later shards only for what the first ones cannot hold, and gives those less', () => {
    const many = Array.from({ length: 60 }, (_, n) => `test/long-${n}.test.ts`);
    const durations = Object.fromEntries(many.map(file => [file, 20_000]));
    const shards = (list: string[], later: number) => createFreeCiPlan(list, 4, durations, 'rev', 8, undefined, true, { shards: later }).shards;
    expect(shards(many.slice(0, 40), 9)).toHaveLength(4);
    const waves = shards(many, 9);
    expect(waves.length).toBeGreaterThan(4);
    expect(Math.max(...waves.slice(4).map(shard => shard.predictedMs))).toBeLessThan(Math.min(...waves.slice(0, 4).map(shard => shard.predictedMs)));
    expect(waves.flatMap(shard => shard.files).sort()).toEqual([...many].sort());
    expect(shards(many, 1)).toHaveLength(5);
    expect(shards(many, 0)).toHaveLength(4);
  });
});

describe('what a traced run touched', () => {
  const root = path.join(scratch, 'checkout');
  fs.mkdirSync(path.join(root, 'test/helpers'), { recursive: true });
  fs.mkdirSync(path.join(root, 'bin'));
  fs.writeFileSync(path.join(root, 'test/a.test.ts'), "import { help } from './helpers/help';\n");
  fs.writeFileSync(path.join(root, 'test/helpers/help.ts'), 'export const help = 1;\n');
  const read = (lines: string[]) => { const reads = new StraceReads(root); for (const line of lines) reads.line(line.replaceAll('ROOT', root)); return reads.finish(); };
  const START = ['10 execve("/usr/bin/bun", ["bun", "test", "./test/a.test.ts"], 0x1 /* 9 vars */) = 0', '10 openat(AT_FDCWD<ROOT>, "ROOT/test/a.test.ts", O_RDONLY) = 3<ROOT/test/a.test.ts>', '10 openat(AT_FDCWD<ROOT>, "ROOT/test/helpers/help.ts", O_RDONLY) = 3<ROOT/test/helpers/help.ts>'];
  const listing = (pid: number, folder: string) => `${pid} getdents64(4<${folder}>, 0x1 /* 3 entries */, 32768) = 96`;
  const empty = (pid: number, folder: string) => `${pid} getdents64(4<${folder}>, 0x1 /* 0 entries */, 32768) = 0`;

  test('files found and not found, in any child and through a link the test made', () => {
    const { touch } = read([...START,
      '10 statx(AT_FDCWD<ROOT>, "missing.json", 0, STATX_ALL, 0x1) = -1 ENOENT (No such file or directory)',
      '11 openat(AT_FDCWD<ROOT/bin>, "tool", O_RDONLY <unfinished ...>',
      '10 vfork() = 11', '11 <... openat resumed>) = 3<ROOT/bin/tool>',
      '11 symlink("ROOT/bin", "/tmp/home/linked") = 0',
      '11 access("/tmp/home/linked/other", R_OK) = 0',
      '11 openat(AT_FDCWD<ROOT>, "/etc/passwd", O_RDONLY) = 3</etc/passwd>',
      '11 openat(AT_FDCWD<ROOT>, "node_modules/x/index.js", O_RDONLY) = 3<ROOT/node_modules/x/index.js>']);
    expect(touch).toEqual(['bin', 'bin/other', 'bin/tool', 'missing.json', 'test/a.test.ts', 'test/helpers/help.ts']);
  });

  test('a folder the test listed counts; the one listing Bun makes of the folders of what it imports does not', () => {
    const bun = ['', '/test', '/test/helpers'].map(folder => empty(10, `ROOT${folder}`));
    expect(read([...START, ...bun]).list).toEqual([]);
    expect(read([...START, ...bun, listing(10, 'ROOT/test'), empty(10, 'ROOT/test')]).list).toEqual(['test']);
    expect(read([...START, ...bun, empty(10, 'ROOT/bin')]).list).toEqual(['bin']);
    expect(read([...START, ...bun, '10 clone(child_stack=NULL) = 12', '12 execve("/bin/ls", ["ls"], 0x1) = 0', empty(12, 'ROOT/test')]).list).toEqual(['test']);
  });

  test("git's index is the list of files, its objects are the history", () => {
    const git = (file: string) => read([...START, '10 vfork() = 12', '12 execve("/usr/bin/git", ["git", "x"], 0x1) = 0', `12 openat(AT_FDCWD<ROOT>, ".git/${file}", O_RDONLY) = 3<ROOT/.git/${file}>`]).git;
    expect([git('config'), git('index'), git('objects/pack/p.pack'), git('objects/ab/cdef')]).toEqual([undefined, 'index', 'history', 'history']);
  });

  test('what every git ls-files of a test leaves out by name does not count as listed', () => {
    const listed = (...commands: string[][]) => {
      const { git, except } = read([...START, ...commands.flatMap((args, at) => [`10 vfork() = ${12 + at}`, `${12 + at} execve("/usr/bin/git", [${['git', ...args].map(arg => `"${arg}"`).join(', ')}], 0x1) = 0`,
        `${12 + at} openat(AT_FDCWD<ROOT>, ".git/index", O_RDONLY) = 3<ROOT/.git/index>`])]);
      return [git, except];
    };
    expect(listed(['ls-files', '-z', '--', ':(exclude)docs', ':!README.md', ':!*.ts'])).toEqual(['index', ['docs', 'README.md']]);
    expect(listed(['ls-files', '--', ':!docs', ':!test/'], ['ls-files', '--', ':!test'])).toEqual(['index', ['test']]);
    expect(listed(['ls-files', '--', ':!docs'], ['ls-files'])).toEqual(['index', undefined]);
    expect(listed(['-C', root, 'ls-files', '--', ':!docs'])).toEqual(['index', ['docs']]);
    expect(listed(['-C', 'lib', 'ls-files', '--', ':!docs'])).toEqual(['index', undefined]);
    expect(listed(['status', '--', ':!docs'])).toEqual(['index', undefined]);
  });

  test('a git command that answers from names alone, or from one fixed commit, does not stand for the list of files', () => {
    const asked = (...args: string[]) => {
      const { git, touch } = read([...START, '10 vfork() = 12', `12 execve("/usr/bin/git", [${['git', ...args].map(arg => `"${arg}"`).join(', ')}], 0x1) = 0`,
        '12 openat(AT_FDCWD<ROOT>, ".git/index", O_RDONLY) = 3<ROOT/.git/index>', '12 openat(AT_FDCWD<ROOT>, ".gitignore", O_RDONLY) = 3<ROOT/.gitignore>',
        '12 newfstatat(AT_FDCWD<ROOT>, "made", 0x1, 0) = -1 ENOENT', ...(args.includes('show') ? ['12 openat(AT_FDCWD<ROOT>, ".git/objects/ab/cdef", O_RDONLY) = 3<ROOT/.git/objects/ab/cdef>'] : [])]);
      return [git, touch.includes('made'), touch.includes('.gitignore')];
    };
    const commit = 'd'.repeat(40);
    expect(asked('-C', '/x', 'rev-parse', '--short', 'HEAD')).toEqual([undefined, false, true]);
    expect(asked('-c', 'a=b', 'for-each-ref', 'refs/heads/')).toEqual([undefined, false, true]);
    expect(asked('check-ignore', 'made')).toEqual([undefined, true, true]);
    expect(asked('check-ignore', '--stdin')[0]).toBe('index');
    expect(asked('rev-parse', ':lib/a.ts')[0]).toBe('index');
    expect(asked('show', `${commit}:lib/a.ts`)[0]).toBeUndefined();
    expect(['HEAD:lib/a.ts', commit].map(what => asked('show', what)[0])).toEqual(['history', 'history']);
  });

  test('a process the test left running is named once the test has ended, and only then', () => {
    const reads = new StraceReads(root);
    for (const line of [...START, '10 vfork() = 13', '13 execve("/bin/sleep", ["sleep", "300"], 0x1) = 0']) reads.line(line.replaceAll('ROOT', root));
    expect(reads.leftBehind()).toEqual([]);
    reads.line('10 +++ exited with 0 +++');
    expect(reads.leftBehind()).toEqual([13]);
  });

  test('a generated file stands for the step that made it, and one nobody made for a test that always runs', () => {
    fs.symlinkSync('bin', path.join(root, 'alias'));
    const files: FileList = { 'bin/tool': blob(1), alias: `120000 ${'2'.repeat(40)}` };
    const setup = { gen: { touch: [], list: [], made: ['.agents/x.md'], needs: [] }, pack: { touch: [], list: [], made: ['dist/app'], needs: ['gen'] } };
    const ignored = new Set(['.agents/x.md', 'dist/app', '.env']);
    expect(testReads({ touch: ['dist/app', 'alias/tool'], list: ['alias'] }, files, setup, ignored, root)).toEqual({ touch: ['alias/tool', 'bin/tool'], list: ['alias', 'bin'], steps: ['gen', 'pack'] });
    expect(testReads({ touch: ['.env'], list: [] }, files, setup, ignored, root).always).toContain('.env');
  });
});

describe('records and pauses on GitHub', () => {
  const now = 2_000_000_000_000;
  const at = (days: number) => Math.floor(now / 1000) - days * 86_400;
  const listed = (...names: string[]) => keptRefs(names.map(name => `${COMMIT}\trefs/gstack/free-reads/${name}`).join('\n'));

  test('the newest pause or resume before the push decides', () => {
    const refs = listed(`${at(3)}-paused-11`, `${at(2)}-resumed-12`, `${at(1)}-paused-13`, `${at(4)}-${'c'.repeat(12)}`, 'nonsense');
    expect(refs).toHaveLength(4);
    expect(pausedBy(refs)).toBe('13');
    expect(pausedBy(refs, at(2) * 1000)).toBeNull();
    expect(pausedBy(refs, at(3) * 1000)).toBe('11');
    expect(pausedBy(listed())).toBeNull();
  });

  test('old refs go, the newest record and the pause that still holds stay', () => {
    const refs = listed(`${at(30)}-paused-11`, `${at(40)}-resumed-9`, `${at(20)}-${'c'.repeat(12)}`, `${at(21)}-${'d'.repeat(12)}`);
    expect(outdated(refs, now).map(entry => entry.what)).toEqual(['d'.repeat(12), 'resumed']);
  });

  test('publish, fetch and verdict through a real repository: a run gets the newest record a minute older than its push, with the pause of that time', () => {
    const home = path.join(scratch, 'repo');
    const origin = path.join(scratch, 'origin.git');
    const run = (command: string, args: string[]) => {
      const ran = Bun.spawnSync([command, ...args], { cwd: home, stdout: 'pipe', stderr: 'pipe' });
      expect([args.join(' '), ran.exitCode, ran.exitCode ? ran.stderr.toString() : '']).toEqual([args.join(' '), 0, '']);
      return ran.stdout.toString();
    };
    const copied = new Set<string>();
    const copy = (file: string) => {
      if (copied.has(file)) return;
      copied.add(file);
      fs.mkdirSync(path.join(home, path.dirname(file)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, file), path.join(home, file));
      const found = new Bun.Transpiler({ loader: 'ts' }).scanImports(fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/^#!/, '//'));
      for (const { path: name } of found) if (name.startsWith('.')) copy(`${path.join(path.dirname(file), name).replace(/\.ts$/, '')}.ts`);
    };
    copy('scripts/free-reads.ts');
    fs.mkdirSync(path.join(home, 'test'), { recursive: true });
    fs.writeFileSync(path.join(home, A), 'one');
    Bun.spawnSync(['git', 'init', '-q', '--bare', origin], { timeout: 10_000 });
    run('git', ['init', '-q', '-b', 'main']);
    run('git', ['add', '-A']);
    run('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'one']);
    run('git', ['remote', 'add', 'origin', origin]);
    const commit = run('git', ['rev-parse', 'HEAD']).trim();
    const script = (...args: string[]) => run(process.execPath, ['--no-env-file', 'scripts/free-reads.ts', ...args]);
    const out = path.join(scratch, 'got.gz');
    const fetched = (before: Date) => { fs.rmSync(out, { force: true }); script('fetch', '--before', before.toISOString(), '--out', out); return fs.existsSync(out) ? unpackFreeReads(fs.readFileSync(out)) : null; };
    const later = new Date(Date.now() + 120_000);
    expect(fetched(later)).toBeNull();
    fs.mkdirSync(path.join(scratch, 'traces'));
    fs.writeFileSync(path.join(scratch, 'traces/part-1.json'), JSON.stringify({ commit, steps: {}, tests: { [A]: { touch: [A], list: [] } } }));
    script('publish', '--traces', path.join(scratch, 'traces'));
    expect(fetched(new Date())).toBeNull();
    const got = fetched(later)!;
    expect([got.commit, got.tests, got.paused, got.files[A]]).toEqual([commit, { [A]: { touch: [A], list: [] } }, undefined, run('git', ['ls-tree', 'HEAD', A]).split('\t')[0]!.replace(' blob ', ' ')]);
    script('verdict', '--run', '77', '--passed', 'true');
    expect(fetched(later)!.paused).toBeUndefined();
    script('verdict', '--run', '78', '--passed', 'false');
    expect(fetched(later)!.paused).toContain('run 78');
  }, 60_000);
});
