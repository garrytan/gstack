import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

const BIN = path.resolve(import.meta.dir, '..', 'bin', 'gstack-docs-candidate');
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function git(cwd: string, ...args: string[]) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 10_000 });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}

function repo() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'docs-candidate-')));
  roots.push(root);
  const dir = path.join(root, 'repo');
  fs.mkdirSync(path.join(dir, 'handbook'), { recursive: true });
  git(root, 'init', '-q', '-b', 'main', dir);
  git(dir, 'config', 'user.email', 't@t'); git(dir, 'config', 'user.name', 't'); git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'maintenance.auto', 'false'); git(dir, 'config', 'gc.auto', '0');
  fs.writeFileSync(path.join(dir, 'app.ts'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(dir, 'handbook', 'guide.md'), '# Guide\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'base');
  git(dir, 'checkout', '-qb', 'feature');
  fs.writeFileSync(path.join(dir, 'app.ts'), 'export const a = 2;\n');
  git(dir, 'commit', '-qam', 'change');
  fs.writeFileSync(path.join(dir, 'odd name\nline.ts'), 'x\n');
  fs.appendFileSync(path.join(dir, 'handbook', 'guide.md'), 'dirty\n');
  return { root, dir, record: path.join(root, 'candidate.json') };
}

const stateDirs = new Map<string, string>();
function stateDirFor(cwd: string): string {
  const key = path.dirname(cwd);
  let dir = stateDirs.get(key);
  if (!dir) {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'docs-candidate-state-')));
    roots.push(dir);
    stateDirs.set(key, dir);
  }
  return dir;
}
const run = (cwd: string, ...args: string[]) => spawnSync(BIN, args, {
  cwd,
  encoding: 'utf8',
  timeout: 20_000,
  env: { ...process.env, GSTACK_STATE_ROOT: stateDirFor(cwd) },
});

describe('gstack-docs-candidate', () => {
  test('snapshot records base, HEAD, index, NUL-safe path lists and content hashes without touching the repository', () => {
    const { dir, record } = repo();
    const gitDir = path.join(dir, '.git');
    const before = fs.readdirSync(gitDir, { recursive: true }) as string[];
    const indexBefore = fs.readFileSync(path.join(gitDir, 'index'));
    const result = run(dir, 'snapshot', '--out', record, '--audit-id', 'a1', '--mode', 'edit', '--base', 'main', '--docs', 'handbook');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`CANDIDATE: ${record}`);
    const saved = JSON.parse(fs.readFileSync(record, 'utf8'));
    expect(saved).toMatchObject({ schema_version: 1, audit_id: 'a1', mode: 'edit', base: git(dir, 'rev-parse', 'main'),
      head: git(dir, 'rev-parse', 'HEAD'), branch: 'feature', committed: ['app.ts'], unstaged: ['handbook/guide.md'],
      untracked: ['odd name\nline.ts'], docs: ['handbook/guide.md'] });
    expect(saved.selected).toEqual(['app.ts', 'handbook/guide.md', 'odd name\nline.ts']);
    expect(saved.hashes['app.ts']).toBe(git(dir, 'hash-object', 'app.ts'));
    expect(saved.index).toHaveLength(2);
    expect(fs.statSync(record).mode & 0o777).toBe(0o600);
    const after = fs.readdirSync(gitDir, { recursive: true }) as string[];
    const changed = [...before.filter(entry => !after.includes(entry)).map(entry => `-${entry}`), ...after.filter(entry => !before.includes(entry)).map(entry => `+${entry}`)];
    expect(after.length, `.git entries changed during snapshot: ${changed.join(', ') || '(same names)'}`).toBe(before.length);
    expect(fs.readFileSync(path.join(gitDir, 'index')).equals(indexBefore)).toBe(true);
  });

  test('compare reports exactly what changed since the snapshot', () => {
    const { dir, record } = repo();
    expect(run(dir, 'snapshot', '--out', record, '--audit-id', 'a1', '--mode', 'edit', '--base', 'main', '--docs', 'handbook').status).toBe(0);
    const unchanged = run(dir, 'compare', record);
    expect(JSON.parse(unchanged.stdout)).toEqual({ audit_id: 'a1', head_changed: false, index_changed: false, content_changed: [], newly_dirty: [] });
    fs.appendFileSync(path.join(dir, 'handbook', 'guide.md'), 'edited\n');
    fs.writeFileSync(path.join(dir, 'new.md'), 'new\n');
    fs.rmSync(path.join(dir, 'odd name\nline.ts'));
    expect(JSON.parse(run(dir, 'compare', record).stdout)).toEqual({ audit_id: 'a1', head_changed: false, index_changed: false,
      content_changed: ['handbook/guide.md', 'odd name\nline.ts'], newly_dirty: ['new.md'] });
    git(dir, 'add', 'new.md');
    expect(JSON.parse(run(dir, 'compare', record).stdout).index_changed).toBe(true);
    git(dir, 'commit', '-qm', 'more');
    expect(JSON.parse(run(dir, 'compare', record).stdout).head_changed).toBe(true);
  });

  test('--select narrows release paths and invalid invocations fail without a record', () => {
    const { dir, root, record } = repo();
    expect(run(dir, 'snapshot', '--out', record, '--audit-id', 'a', '--mode', 'read-only', '--base', 'main', '--select', 'app.ts').status).toBe(0);
    expect(JSON.parse(fs.readFileSync(record, 'utf8')).selected).toEqual(['app.ts']);
    for (const args of [
      ['snapshot', '--out', path.join(dir, 'inside.json'), '--audit-id', 'a', '--mode', 'edit', '--base', 'main'],
      ['snapshot', '--out', path.join(root, 'x.json'), '--audit-id', 'a', '--mode', 'write', '--base', 'main'],
      ['snapshot', '--out', path.join(root, 'y.json'), '--audit-id', 'a', '--mode', 'edit', '--base', 'no-such-rev'],
      ['snapshot', '--out', path.join(root, 'z.json'), '--audit-id', 'a', '--mode', 'edit', '--base', 'main', '--force', 'x'],
      ['compare'], ['compare', path.join(root, 'missing.json')], ['install'], ['--help', 'snapshot'],
    ]) {
      const result = run(dir, ...args);
      expect(result.status, args.join(' ')).toBe(1);
      expect(result.stderr).toContain('gstack-docs-candidate:');
    }
    expect(fs.existsSync(path.join(dir, 'inside.json'))).toBe(false);
  });

  // Value: protects=--docs takes a comma-separated list as well as repeated flags, a path that exists is taken whole even with a space or a comma in it, and a space-separated list is refused instead of recorded as one missing path; fails_when=--docs "a, b" records one path "a, b" (gstack-evals#191 /ship), a single path or an existing spaced path stops working, or "a b" is silently recorded;
  //   why_new=each --docs value was one path; seam=gstack-docs-candidate snapshot; no_claim=--select, which still takes one path per flag
  test('--docs splits a comma-separated list; an existing path is taken whole; a space-separated list is refused', () => {
    const { dir, root, record } = repo();
    fs.writeFileSync(path.join(dir, 'my notes.md'), 'n\n');
    fs.writeFileSync(path.join(dir, 'a,b.md'), 'c\n');
    let call = 0;
    const docs = (...values: string[]) => {
      const cap = path.join(stateDirFor(dir), `cap-${++call}.json`);
      const r = run(dir, 'snapshot', '--out', record, '--audit-id', 'a1', '--mode', 'edit', '--base', 'main', '--broad-cap', cap, ...values.flatMap(v => ['--docs', v]));
      expect(r.status, r.stderr).toBe(0);
      return JSON.parse(fs.readFileSync(record, 'utf8')).docs;
    };
    expect(docs('handbook')).toEqual(['handbook/guide.md']);
    expect(docs('handbook, app.ts')).toEqual(['app.ts', 'handbook/guide.md']);
    expect(docs('handbook,app.ts,', 'my notes.md')).toEqual(['app.ts', 'handbook/guide.md', 'my notes.md']);
    expect(docs('a,b.md')).toEqual(['a,b.md']);
    fs.rmSync(record);
    const spaced = run(dir, 'snapshot', '--out', record, '--audit-id', 'a1', '--mode', 'edit', '--base', 'main', '--docs', 'handbook app.ts');
    expect([spaced.status, spaced.stderr.trim()]).toEqual([1, 'gstack-docs-candidate: --docs "handbook app.ts" names no file or directory and holds whitespace: repeat --docs for each path, or separate paths with commas']);
    expect(fs.existsSync(record)).toBe(false);
    for (const empty of ['', ' ', ',']) {
      const r = run(dir, 'snapshot', '--out', record, '--audit-id', 'a1', '--mode', 'edit', '--base', 'main', '--docs', empty);
      expect([r.status, r.stderr.trim()]).toEqual([1, `gstack-docs-candidate: --docs ${JSON.stringify(empty)} names no path: give a file or directory, repeat --docs for each path, or separate paths with commas`]);
      expect(fs.existsSync(record)).toBe(false);
    }
    expect(fs.readdirSync(root)).toEqual(['repo']);
  });

  test('--help prints the usage it names in its errors', () => {
    const { dir } = repo();
    const help = run(dir, '--help');
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).toContain('gstack-docs-candidate snapshot --out <candidate.json>');
    expect(help.stdout).toContain('gstack-docs-candidate compare <candidate.json>');
    expect(run(dir, 'install').stderr).toContain(help.stdout.trim());
  });

  // PR gate run 38990111230 (ship-docsync-stale-after): an agent needing the post-child snapshot ran
  // `gstack-docs-candidate snapshot --help`, which exited 1 as an unknown argument.
  test('snapshot --help and compare --help print the usage and exit 0 before any side effect', () => {
    const { dir, root } = repo();
    const before = fs.readdirSync(root, { recursive: true }).sort();
    const usage = run(dir, '--help').stdout;
    for (const command of ['snapshot', 'compare']) {
      const help = run(dir, command, '--help');
      expect(help.status, help.stderr).toBe(0);
      expect(help.stdout).toBe(usage);
    }
    for (const args of [['snapshot', '--help', '--out', path.join(root, 'x.json')], ['compare', '--help', path.join(root, 'x.json')],
      ['snapshot', '--out', path.join(root, 'y.json'), '--help'], ['compare', '-h']]) {
      const result = run(dir, ...args);
      expect(result.status, args.join(' ')).toBe(1);
      expect(result.stdout).toBe('');
    }
    expect(fs.readdirSync(root, { recursive: true }).sort()).toEqual(before);
  });

  test('compare names the record path, each missing or wrong field and the snapshot fix, keeping exit 1', () => {
    const { dir, root } = repo();
    // A post-audit snapshot over the candidate would replace the before-audit baseline, so the ownership
    // check would compare current files with themselves; the fix line must never send an agent there.
    const fix = 'Fix: the candidate must be the record the Prepare snapshot wrote. To rebuild it, rerun the Prepare snapshot (gstack-docs-candidate snapshot --out <path> --audit-id <id> --mode edit --base <rev> ...) only before dispatching the child audit. After the audit, never snapshot over it: the post-child snapshot uses a different --out (<audit-id>-post.json).';
    const cases: Array<[string, string, string[]]> = [
      ['legacy.json', JSON.stringify({ audit_id: 'a', base_sha: 'x', content_hashes: {} }),
        ['missing or wrong schema_version (want 1)', 'missing or wrong base (want the base commit SHA string)', 'missing or wrong hashes (want an object of path -> blob id)']],
      ['null-hashes.json', JSON.stringify({ schema_version: 1, base: 'x', hashes: null }), ['missing or wrong hashes (want an object of path -> blob id)']],
      ['version.json', JSON.stringify({ schema_version: 2, base: 'x', hashes: {} }), ['missing or wrong schema_version (want 1)']],
      ['array.json', '[]', ['not a JSON object']],
      ['broken.json', '{', ['not valid JSON']],
    ];
    for (const [name, body, problems] of cases) {
      const file = path.join(root, name);
      fs.writeFileSync(file, body);
      const result = run(dir, 'compare', file);
      expect(result.status, name).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr.trim()).toBe(`gstack-docs-candidate: ${file} is not a gstack-docs-candidate record: ${problems.join('; ')}. ${fix}`);
    }
  });

  // Value: protects=a post snapshot records the files its audit edited (before and after) and carries only this run's earlier
  //   audits, so receipt write can reset every file one /ship run's audits edited (GST-1616); fails_when=--pre records untouched
  //   files or misses an added one, or --carry accepts a snapshot without --pre/--run or without edited; why_new=GST-1616;
  //   seam=gstack-docs-candidate snapshot; no_claim=the receipt binding (test/review-exclude.test.ts)
  test('--pre records the audit\'s edits; --carry needs --pre, --run and an earlier post snapshot that recorded them', () => {
    const { dir, root } = repo();
    let preCap = 0;
    const args = (id: string, out: string, ...extra: string[]) => ['snapshot', '--out', path.join(root, out), '--audit-id', id, '--mode', 'edit', '--base', 'main', '--docs', 'handbook', '--run', 'r1', ...(extra.includes('--pre') ? [] : ['--broad-cap', path.join(stateDirFor(dir), `pre-cap-${++preCap}.json`)]), ...extra];
    expect(run(dir, ...args('a1', 'a1.json')).status).toBe(0);
    fs.writeFileSync(path.join(dir, 'handbook', 'new.md'), '# New\n');
    expect(run(dir, ...args('a1', 'a1-plain.json')).status).toBe(0);
    const post = run(dir, ...args('a1', 'a1-post.json', '--pre', path.join(root, 'a1.json')));
    expect(post.status, post.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(root, 'a1-post.json'), 'utf8'))).toMatchObject({ run_id: 'r1', edited: { 'handbook/new.md': { before: null, after: git(dir, 'hash-object', 'handbook/new.md') } } });
    expect(Object.keys(JSON.parse(fs.readFileSync(path.join(root, 'a1-post.json'), 'utf8')).edited)).toEqual(['handbook/new.md']);
    const refused = (extra: string[], why: string) => {
      const r = run(dir, ...args('a2', 'a2-post.json', ...extra));
      expect({ status: r.status, written: fs.existsSync(path.join(root, 'a2-post.json')) }).toEqual({ status: 1, written: false });
      expect(r.stderr).toContain(why);
    };
    expect(run(dir, ...args('a2', 'a2.json')).status).toBe(0);
    refused(['--carry', path.join(root, 'a1-post.json')], '--carry needs --pre and --run');
    refused(['--pre', path.join(root, 'a2.json'), '--carry', path.join(root, 'a1-plain.json')], 'names no edited files');
    // Value: protects=snapshot refuses a carry of this same audit, a carry whose HEAD is not an ancestor, another audit's --pre and a
    //   repeated or empty --run/--pre/--carry; fails_when=one of those guards in carried(), auditEdits() or optional() is dropped;
    //   why_new=only the missing --pre/--run and missing edited refusals were covered; seam=none; no_claim=the receipt binding
    const orphan = git(dir, 'commit-tree', '-m', 'orphan', git(dir, 'hash-object', '-t', 'tree', '-w', '/dev/null'));
    const forged = path.join(root, 'a1-orphan.json');
    fs.writeFileSync(forged, JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(root, 'a1-post.json'), 'utf8')), head: orphan }));
    refused(['--pre', path.join(root, 'a2.json'), '--carry', forged], 'is not an ancestor of HEAD');
    refused(['--pre', path.join(root, 'a1.json')], 'is not this audit\'s Prepare snapshot');
    refused(['--run', 'r1'], '--run is allowed once');
    refused(['--pre', ' '], '--pre must be a non-empty one-line value');
    refused(['--pre', path.join(root, 'a2.json'), '--carry', path.join(root, 'a1-post.json'), '--carry', path.join(root, 'a1-post.json')], '--carry is allowed once');
    const self = run(dir, ...args('a1', 'a1-self.json', '--pre', path.join(root, 'a1.json'), '--carry', path.join(root, 'a1-post.json')));
    expect({ status: self.status, written: fs.existsSync(path.join(root, 'a1-self.json')) }).toEqual({ status: 1, written: false });
    expect(self.stderr).toContain('is this audit (a1), not an earlier one');
  });

  // Value: protects=a third audit's post snapshot carries the whole chain oldest first (the carried snapshot's earlier[] prepended);
  //   fails_when=carried() keeps only the directly carried audit or reorders the chain; why_new=no test carried more than one audit;
  //   seam=none; no_claim=the receipt reset over three audits (test/review-exclude.test.ts)
  test('--carry of a post snapshot that itself carried an audit records the whole chain, oldest first', () => {
    const { dir, root } = repo();
    const audit = (id: string, file: string, carry?: string) => {
      const args = ['snapshot', '--audit-id', id, '--mode', 'edit', '--base', 'main', '--docs', 'handbook', '--run', 'r1'];
      expect(run(dir, ...args, '--broad-cap', path.join(stateDirFor(dir), `${id}-cap.json`), '--out', path.join(root, `${id}.json`)).status).toBe(0);
      fs.writeFileSync(path.join(dir, 'handbook', file), `# ${id}\n`);
      const post = run(dir, ...args, '--out', path.join(root, `${id}-post.json`), '--pre', path.join(root, `${id}.json`), ...(carry ? ['--carry', path.join(root, carry)] : []));
      expect(post.status, post.stderr).toBe(0);
      return JSON.parse(fs.readFileSync(path.join(root, `${id}-post.json`), 'utf8'));
    };
    audit('a1', 'one.md');
    audit('a2', 'two.md', 'a1-post.json');
    const third = audit('a3', 'three.md', 'a2-post.json');
    expect(third.earlier.map((e: { audit_id: string; run_id: string }) => [e.audit_id, e.run_id])).toEqual([['a1', 'r1'], ['a2', 'r1']]);
    expect(Object.keys(third.earlier[0].edited)).toEqual(['handbook/one.md']);
    expect(Object.keys(third.earlier[1].edited)).toEqual(['handbook/two.md']);
  });

  test('/ship records post-child hashes with the helper, so Step 16 compares instead of retyping', () => {
    // ci-37198445662 gate-census-2: ship-docsync-completion/-store parents spent 45-78 s of model time
    // retyping hash maps, child output and records into several artifacts after the child returned.
    const gate = fs.readFileSync(path.resolve(import.meta.dir, '..', 'ship/sections/documentation.md.tmpl'), 'utf8').replace(/\s+/g, ' ');
    expect(gate).toContain('post-child hashes (rerun the Prepare `snapshot` with only `--out <audit-id>-post.json` changed and `--pre <its Prepare snapshot>` added, plus, on a re-audit, `--carry <the earlier audit\'s -post.json>`, or `--carry-stopped <its Prepare snapshot>` when it stopped before its post snapshot (each flag once), so receipt write resets both audits\' files; Step 16 `compare`s it; never type hashes)');
    expect(gate).toContain('Save records once; cite files by path, never copying their content.');
    const { dir, root, record } = repo();
    const args = ['--audit-id', 'a1', '--mode', 'edit', '--base', 'main', '--docs', 'handbook'];
    expect(run(dir, 'snapshot', '--out', record, ...args).status).toBe(0);
    fs.appendFileSync(path.join(dir, 'handbook', 'guide.md'), 'child edit\n');
    expect(JSON.parse(run(dir, 'compare', record).stdout).content_changed).toEqual(['handbook/guide.md']);
    const post = path.join(root, 'a1-post.json');
    expect(run(dir, 'snapshot', '--out', post, ...args).status).toBe(0);
    expect(JSON.parse(run(dir, 'compare', post).stdout)).toEqual({ audit_id: 'a1', head_changed: false, index_changed: false, content_changed: [], newly_dirty: [] });
    fs.appendFileSync(path.join(dir, 'app.ts'), '// later edit\n');
    fs.writeFileSync(path.join(dir, 'late.md'), 'late\n');
    expect(JSON.parse(run(dir, 'compare', post).stdout)).toMatchObject({ content_changed: ['app.ts'], newly_dirty: ['late.md'] });
  });

  function cleanRepo(appLines = 'export const a = 1;\n', objectFormat = 'sha1') {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'docs-candidate-clean-')));
    roots.push(root);
    const dir = path.join(root, 'repo');
    fs.mkdirSync(path.join(dir, 'handbook'), { recursive: true });
    git(root, 'init', '-q', '-b', 'main', `--object-format=${objectFormat}`, dir);
    git(dir, 'config', 'user.email', 't@t'); git(dir, 'config', 'user.name', 't'); git(dir, 'config', 'commit.gpgsign', 'false');
    git(dir, 'config', 'maintenance.auto', 'false'); git(dir, 'config', 'gc.auto', '0');
    fs.writeFileSync(path.join(dir, 'app.ts'), appLines);
    fs.writeFileSync(path.join(dir, 'handbook', 'guide.md'), '# Guide\n');
    git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'base');
    git(dir, 'checkout', '-qb', 'feature');
    fs.writeFileSync(path.join(dir, 'app.ts'), appLines.replace('a = 1', 'a = 2'));
    git(dir, 'commit', '-qam', 'branch change');
    let snapCap = 0;
    const snap = (out: string, id: string, base: string, extra: string[] = []) =>
      run(dir, 'snapshot', '--out', path.join(root, out), '--audit-id', id, '--mode', 'edit', '--base', base, '--docs', 'handbook', '--run', 'r1', ...(extra.includes('--pre') ? [] : ['--broad-cap', path.join(stateDirFor(dir), `clean-cap-${++snapCap}.json`)]), ...extra);
    return { root, dir, snap };
  }

  // Value: protects=--carry-stopped recovers across clean base merge(s) with zero own-diff change without writing to .git
  //   or misattributing base docs edits to the stopped audit; fails_when=--carry-stopped demands strict prepare.head === pre.head
  //   or records main's edits inside earlier[0].edited; why_new=clean base merge between blocked attempt 1 and attempt 2;
  //   seam=gstack-docs-candidate snapshot --carry-stopped; no_claim=receipt binding (covered in review-exclude-stopped-audit.test.ts)
  test('--carry-stopped succeeds across clean base merge(s) with zero own-diff change and leaves .git untouched', () => {
    const { root, dir, snap } = cleanRepo();
    const head1 = git(dir, 'rev-parse', 'HEAD');
    expect(snap('a1.json', 'a1', 'main').status).toBe(0);

    // Docs fix lands on main; branch cleanly merges main twice.
    git(dir, 'checkout', '-q', 'main');
    fs.writeFileSync(path.join(dir, 'handbook', 'guide.md'), '# Guide\nFixed on main.\n');
    git(dir, 'commit', '-qam', 'main docs fix');
    git(dir, 'checkout', '-q', 'feature');
    git(dir, 'merge', '-q', '--no-edit', 'main');
    git(dir, 'checkout', '-q', 'main');
    fs.writeFileSync(path.join(dir, 'handbook', 'extra.md'), '# Extra\n');
    git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'second main docs fix');
    git(dir, 'checkout', '-q', 'feature');
    git(dir, 'merge', '-q', '--no-edit', 'main');

    expect(snap('a2.json', 'a2', 'main').status).toBe(0);
    // Attempt 2 edits a doc file in edit mode before saving its post snapshot.
    fs.appendFileSync(path.join(dir, 'handbook', 'guide.md'), 'Attempt 2 note.\n');

    const gitDir = path.join(dir, '.git');
    const beforeGit = fs.readdirSync(gitDir, { recursive: true }) as string[];
    const indexBefore = fs.readFileSync(path.join(gitDir, 'index'));

    const post = snap('a2-post.json', 'a2', 'main', ['--pre', path.join(root, 'a2.json'), '--carry-stopped', path.join(root, 'a1.json')]);
    expect(post.status, post.stderr).toBe(0);
    expect(post.stdout).toContain('earlier: a1');

    const saved = JSON.parse(fs.readFileSync(path.join(root, 'a2-post.json'), 'utf8'));
    expect(saved.earlier).toEqual([{ run_id: 'r1', audit_id: 'a1', head: head1, edited: {} }]);
    expect(Object.keys(saved.edited)).toEqual(['handbook/guide.md']);
    expect((fs.readdirSync(gitDir, { recursive: true }) as string[]).length).toBe(beforeGit.length);
    expect(fs.readFileSync(path.join(gitDir, 'index')).equals(indexBefore)).toBe(true);
  });

  // Value: protects=a stopped audit carries across a base merge when autocrlf makes the snapshot hash CRLF bytes, in SHA-1 and
  //   SHA-256 repositories; fails_when=the filtered blob is hashed as SHA-1 whatever the repository uses; why_new=review finding;
  //   seam=holdsBlob() behind snapshot --carry-stopped; no_claim=-
  test('--carry-stopped matches CRLF working files in SHA-1 and SHA-256 repositories', () => {
    for (const objectFormat of ['sha1', 'sha256']) {
      const { root, dir, snap } = cleanRepo(undefined, objectFormat);
      git(dir, 'config', 'core.autocrlf', 'true');
      fs.rmSync(path.join(dir, 'handbook', 'guide.md')); git(dir, 'checkout', '--', 'handbook/guide.md');
      expect(fs.readFileSync(path.join(dir, 'handbook', 'guide.md'), 'utf8')).toBe('# Guide\r\n');
      expect(snap('a1.json', 'a1', 'main').status).toBe(0);
      git(dir, 'checkout', '-q', 'main');
      fs.writeFileSync(path.join(dir, 'other.ts'), 'export const b = 1;\n');
      git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'main change');
      git(dir, 'checkout', '-q', 'feature'); git(dir, 'merge', '-q', '--no-edit', 'main');
      expect(snap('a2.json', 'a2', 'main').status).toBe(0);
      const post = snap('a2-post.json', 'a2', 'main', ['--pre', path.join(root, 'a2.json'), '--carry-stopped', path.join(root, 'a1.json')]);
      expect(post.status, `${objectFormat}: ${post.stderr}`).toBe(0);
    }
  });

  // Value: protects=--carry-stopped fails closed on any non-base-merge branch commit, evil merge, conflicted merge resolution,
  //   side-branch merge, stale base, or cross-run mismatch after prepare.head; fails_when=ancestor check alone admits unrecorded own edits;
  //   why_new=fail-closed guards for cross-HEAD --carry-stopped; seam=gstack-docs-candidate snapshot --carry-stopped; no_claim=-
  test('--carry-stopped fails closed on branch commits, evil or conflicted merges, side-branch merges, stale base, and cross-run mismatch', () => {
    // 1. Direct branch commit after prepare.head (even followed by a clean base merge).
    {
      const { root, dir, snap } = cleanRepo();
      expect(snap('a1.json', 'a1', 'main').status).toBe(0);
      fs.writeFileSync(path.join(dir, 'extra.ts'), 'export const b = 1;\n');
      git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'own edit');
      git(dir, 'checkout', '-q', 'main');
      fs.writeFileSync(path.join(dir, 'handbook', 'guide.md'), '# Updated on main\n');
      git(dir, 'commit', '-qam', 'main fix');
      git(dir, 'checkout', '-q', 'feature');
      git(dir, 'merge', '-q', '--no-edit', 'main');
      expect(snap('a2.json', 'a2', 'main').status).toBe(0);
      const r = snap('a2-post.json', 'a2', 'main', ['--pre', path.join(root, 'a2.json'), '--carry-stopped', path.join(root, 'a1.json')]);
      expect({ status: r.status, written: fs.existsSync(path.join(root, 'a2-post.json')) }).toEqual({ status: 1, written: false });
      expect(r.stderr).toContain('is not a base merge');
    }

    // 2. Evil merge (manual edit inside a base merge commit) leaves .git untouched and fails closed.
    {
      const { root, dir, snap } = cleanRepo();
      expect(snap('a1.json', 'a1', 'main').status).toBe(0);
      git(dir, 'checkout', '-q', 'main');
      fs.writeFileSync(path.join(dir, 'handbook', 'guide.md'), '# Updated on main\n');
      git(dir, 'commit', '-qam', 'main fix');
      git(dir, 'checkout', '-q', 'feature');
      git(dir, 'merge', '-q', '--no-commit', '--no-ff', 'main');
      fs.writeFileSync(path.join(dir, 'app.ts'), 'export const a = 999;\n');
      git(dir, 'add', 'app.ts'); git(dir, 'commit', '-qm', 'evil merge');
      expect(snap('a2.json', 'a2', 'main').status).toBe(0);
      const gitDir = path.join(dir, '.git');
      const beforeGit = fs.readdirSync(gitDir, { recursive: true }) as string[];
      const r = snap('a2-post.json', 'a2', 'main', ['--pre', path.join(root, 'a2.json'), '--carry-stopped', path.join(root, 'a1.json')]);
      expect({ status: r.status, written: fs.existsSync(path.join(root, 'a2-post.json')) }).toEqual({ status: 1, written: false });
      expect(r.stderr).toContain('holds edits outside a clean base merge');
      expect((fs.readdirSync(gitDir, { recursive: true }) as string[]).length).toBe(beforeGit.length);
    }

    // 3. Conflicted merge resolved manually fails closed.
    {
      const { root, dir, snap } = cleanRepo();
      expect(snap('a1.json', 'a1', 'main').status).toBe(0);
      git(dir, 'checkout', '-q', 'main');
      fs.writeFileSync(path.join(dir, 'app.ts'), 'export const a = 3;\n');
      git(dir, 'commit', '-qam', 'conflicting main change');
      git(dir, 'checkout', '-q', 'feature');
      const merge = spawnSync('git', ['merge', 'main'], { cwd: dir, encoding: 'utf8', timeout: 10_000 });
      expect(merge.status).not.toBe(0);
      fs.writeFileSync(path.join(dir, 'app.ts'), 'export const a = 2;\n');
      git(dir, 'add', 'app.ts'); git(dir, 'commit', '-qm', 'resolved conflict');
      expect(snap('a2.json', 'a2', 'main').status).toBe(0);
      const r = snap('a2-post.json', 'a2', 'main', ['--pre', path.join(root, 'a2.json'), '--carry-stopped', path.join(root, 'a1.json')]);
      expect({ status: r.status, written: fs.existsSync(path.join(root, 'a2-post.json')) }).toEqual({ status: 1, written: false });
      expect(r.stderr).toContain('had conflicts');
    }

    // 4. Side-branch merge (second parent not in base) fails closed.
    {
      const { root, dir, snap } = cleanRepo();
      const oldBase = git(dir, 'rev-parse', 'main');
      expect(snap('a1.json', 'a1', oldBase).status).toBe(0);
      git(dir, 'checkout', '-qb', 'side', 'main');
      fs.writeFileSync(path.join(dir, 'side.ts'), 'export const s = 1;\n');
      git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'side commit');
      git(dir, 'checkout', '-q', 'feature');
      git(dir, 'merge', '-q', '--no-edit', 'side');
      expect(snap('a2.json', 'a2', oldBase).status).toBe(0);
      const r = snap('a2-post.json', 'a2', oldBase, ['--pre', path.join(root, 'a2.json'), '--carry-stopped', path.join(root, 'a1.json')]);
      expect({ status: r.status, written: fs.existsSync(path.join(root, 'a2-post.json')) }).toEqual({ status: 1, written: false });
      expect(r.stderr).toMatch(/brings in [0-9a-f]+, which base [0-9a-f]+ does not hold/);
    }

    // 5. Real stale --base (merged newer main, passed old base SHA to a2) fails closed.
    {
      const { root, dir, snap } = cleanRepo();
      const oldBase = git(dir, 'rev-parse', 'main');
      expect(snap('a1.json', 'a1', oldBase).status).toBe(0);
      git(dir, 'checkout', '-q', 'main');
      fs.writeFileSync(path.join(dir, 'handbook', 'guide.md'), '# Newer main\n');
      git(dir, 'commit', '-qam', 'main fix');
      git(dir, 'checkout', '-q', 'feature');
      git(dir, 'merge', '-q', '--no-edit', 'main');
      expect(snap('a2.json', 'a2', oldBase).status).toBe(0);
      const r = snap('a2-post.json', 'a2', oldBase, ['--pre', path.join(root, 'a2.json'), '--carry-stopped', path.join(root, 'a1.json')]);
      expect({ status: r.status, written: fs.existsSync(path.join(root, 'a2-post.json')) }).toEqual({ status: 1, written: false });
      expect(r.stderr).toMatch(/brings in [0-9a-f]+, which base [0-9a-f]+ does not hold/);
    }

    // 6. Cross-run mismatch still fails closed across a clean base merge.
    {
      const { root, dir, snap } = cleanRepo();
      expect(run(dir, 'snapshot', '--out', path.join(root, 'other.json'), '--audit-id', 'a1', '--mode', 'edit', '--base', 'main', '--docs', 'handbook', '--run', 'r-other').status).toBe(0);
      git(dir, 'checkout', '-q', 'main');
      fs.writeFileSync(path.join(dir, 'handbook', 'guide.md'), '# Updated\n');
      git(dir, 'commit', '-qam', 'main fix');
      git(dir, 'checkout', '-q', 'feature');
      git(dir, 'merge', '-q', '--no-edit', 'main');
      expect(snap('a2.json', 'a2', 'main').status).toBe(0);
      const r = snap('a2-post.json', 'a2', 'main', ['--pre', path.join(root, 'a2.json'), '--carry-stopped', path.join(root, 'other.json')]);
      expect({ status: r.status, written: fs.existsSync(path.join(root, 'a2-post.json')) }).toEqual({ status: 1, written: false });
      expect(r.stderr).toContain('another /ship run');
    }
  }, 60_000);

  // Value: protects=--carry-stopped fails closed on non-ancestor/rebased heads, dirty working trees at prepare or pre,
  //   tampered hashes, and base changes that alter the branch's own patch; fails_when=rebase, dirty state or altered branch diff passes;
  //   why_new=covers rebase, dirty working tree and own-diff guards for cross-HEAD --carry-stopped;
  //   seam=gstack-docs-candidate snapshot --carry-stopped; no_claim=-
  test('--carry-stopped fails closed on rebased/non-ancestor head, dirty working trees, and own-diff changes', () => {
    // 1. Rebased (non-ancestor) head fails closed.
    {
      const { root, dir, snap } = cleanRepo();
      expect(snap('a1.json', 'a1', 'main').status).toBe(0);
      git(dir, 'checkout', '-q', 'main');
      fs.writeFileSync(path.join(dir, 'handbook', 'guide.md'), '# Updated on main\n');
      git(dir, 'commit', '-qam', 'main fix');
      git(dir, 'checkout', '-q', 'feature');
      git(dir, 'rebase', '-q', 'main');
      expect(snap('a2.json', 'a2', 'main').status).toBe(0);
      const r = snap('a2-post.json', 'a2', 'main', ['--pre', path.join(root, 'a2.json'), '--carry-stopped', path.join(root, 'a1.json')]);
      expect({ status: r.status, written: fs.existsSync(path.join(root, 'a2-post.json')) }).toEqual({ status: 1, written: false });
      expect(r.stderr).toContain('not an ancestor');
    }

    // 2. Dirty working tree at prepare (a1) or pre (a2) fails closed, and forged hashes with cleared dirty lists fail closed.
    {
      const { root, dir, snap } = cleanRepo();
      fs.writeFileSync(path.join(dir, 'scratch.txt'), 'dirty\n');
      expect(snap('a1-dirty.json', 'a1', 'main').status).toBe(0);
      fs.rmSync(path.join(dir, 'scratch.txt'));
      expect(snap('a1-clean.json', 'a1', 'main').status).toBe(0);
      git(dir, 'checkout', '-q', 'main');
      fs.writeFileSync(path.join(dir, 'handbook', 'guide.md'), '# Updated on main\n');
      git(dir, 'commit', '-qam', 'main fix');
      git(dir, 'checkout', '-q', 'feature');
      git(dir, 'merge', '-q', '--no-edit', 'main');
      expect(snap('a2-clean.json', 'a2', 'main').status).toBe(0);

      const dirtyPre1 = snap('out1.json', 'a2', 'main', ['--pre', path.join(root, 'a2-clean.json'), '--carry-stopped', path.join(root, 'a1-dirty.json')]);
      expect({ status: dirtyPre1.status, written: fs.existsSync(path.join(root, 'out1.json')) }).toEqual({ status: 1, written: false });
      expect(dirtyPre1.stderr).toContain('dirty working tree');

      // Tampered snapshot: empty dirty arrays, altered hash.
      const forged = JSON.parse(fs.readFileSync(path.join(root, 'a1-clean.json'), 'utf8'));
      forged.hashes['app.ts'] = '0'.repeat(40);
      fs.writeFileSync(path.join(root, 'a1-forged.json'), JSON.stringify(forged));
      const forgedRes = snap('out2.json', 'a2', 'main', ['--pre', path.join(root, 'a2-clean.json'), '--carry-stopped', path.join(root, 'a1-forged.json')]);
      expect({ status: forgedRes.status, written: fs.existsSync(path.join(root, 'out2.json')) }).toEqual({ status: 1, written: false });
      expect(forgedRes.stderr).toContain('content HEAD does not hold');

      // Dirty working tree at attempt 2's Prepare snapshot (a2).
      fs.appendFileSync(path.join(dir, 'app.ts'), '// uncommitted edit\n');
      expect(snap('a2-dirty.json', 'a2', 'main').status).toBe(0);
      const dirtyPre2 = snap('out3.json', 'a2', 'main', ['--pre', path.join(root, 'a2-dirty.json'), '--carry-stopped', path.join(root, 'a1-clean.json')]);
      expect({ status: dirtyPre2.status, written: fs.existsSync(path.join(root, 'out3.json')) }).toEqual({ status: 1, written: false });
      expect(dirtyPre2.stderr).toContain('dirty working tree');
    }

    // 3. Base change within 3-line hunk context of a branch-owned file alters the branch's own patch -> fails closed.
    {
      const { root, dir, snap } = cleanRepo('export const a = 1;\nexport const b = 1;\nexport const c = 1;\nexport const d = 1;\n');
      expect(snap('a1.json', 'a1', 'main').status).toBe(0);
      git(dir, 'checkout', '-q', 'main');
      fs.writeFileSync(path.join(dir, 'app.ts'), 'export const a = 1;\nexport const b = 1;\nexport const c = 99;\nexport const d = 1;\n');
      git(dir, 'commit', '-qam', 'main edits adjacent context line');
      git(dir, 'checkout', '-q', 'feature');
      git(dir, 'merge', '-q', '--no-edit', 'main');
      expect(snap('a2.json', 'a2', 'main').status).toBe(0);
      const r = snap('a2-post.json', 'a2', 'main', ['--pre', path.join(root, 'a2.json'), '--carry-stopped', path.join(root, 'a1.json')]);
      expect({ status: r.status, written: fs.existsSync(path.join(root, 'a2-post.json')) }).toEqual({ status: 1, written: false });
      expect(r.stderr).toContain('own patch changed');
    }

    // 4. Base merge absorbing a branch-added file changes own diff paths -> fails closed.
    {
      const { root, dir, snap } = cleanRepo();
      fs.writeFileSync(path.join(dir, 'shared.ts'), 'export const s = 1;\n');
      git(dir, 'add', 'shared.ts'); git(dir, 'commit', '-qm', 'branch adds shared.ts');
      expect(snap('a1.json', 'a1', 'main').status).toBe(0);
      git(dir, 'checkout', '-q', 'main');
      fs.writeFileSync(path.join(dir, 'shared.ts'), 'export const s = 1;\n');
      git(dir, 'add', 'shared.ts'); git(dir, 'commit', '-qm', 'main adds identical shared.ts');
      git(dir, 'checkout', '-q', 'feature');
      git(dir, 'merge', '-q', '--no-edit', 'main');
      expect(snap('a2.json', 'a2', 'main').status).toBe(0);
      const r = snap('a2-post.json', 'a2', 'main', ['--pre', path.join(root, 'a2.json'), '--carry-stopped', path.join(root, 'a1.json')]);
      expect({ status: r.status, written: fs.existsSync(path.join(root, 'a2-post.json')) }).toEqual({ status: 1, written: false });
      expect(r.stderr).toContain('own diff paths changed');
    }

    // 5. Reverse merge (prepare.head reachable only via second parent), non-ancestor prepare.base, missing index, and invalid head SHA fail closed.
    {
      const { root, dir, snap } = cleanRepo();
      expect(snap('a1.json', 'a1', 'main').status).toBe(0);
      git(dir, 'checkout', '-qb', 'alt', 'main');
      fs.writeFileSync(path.join(dir, 'handbook', 'guide.md'), '# Alt\n');
      git(dir, 'commit', '-qam', 'alt commit');
      git(dir, 'merge', '-q', '--no-edit', '--no-ff', 'feature');
      expect(snap('a2.json', 'a2', 'main').status).toBe(0);
      const rev = snap('rev.json', 'a2', 'main', ['--pre', path.join(root, 'a2.json'), '--carry-stopped', path.join(root, 'a1.json')]);
      expect({ status: rev.status, written: fs.existsSync(path.join(root, 'rev.json')) }).toEqual({ status: 1, written: false });
      expect(rev.stderr).toContain('first-parent history does not run back');

      // Switch back to feature with a clean base merge to test forged prepare.base, missing index, and invalid head SHA.
      git(dir, 'checkout', '-q', 'main');
      fs.writeFileSync(path.join(dir, 'handbook', 'extra.md'), '# Extra\n');
      git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'main extra');
      git(dir, 'checkout', '-q', 'feature');
      git(dir, 'merge', '-q', '--no-edit', 'main');
      expect(snap('a3.json', 'a3', 'main').status).toBe(0);

      const a1Obj = JSON.parse(fs.readFileSync(path.join(root, 'a1.json'), 'utf8'));
      const badBase = path.join(root, 'a1-bad-base.json');
      fs.writeFileSync(badBase, JSON.stringify({ ...a1Obj, base: git(dir, 'rev-parse', 'alt') }));
      const badBaseRes = snap('bad-base.json', 'a3', 'main', ['--pre', path.join(root, 'a3.json'), '--carry-stopped', badBase]);
      expect({ status: badBaseRes.status, written: fs.existsSync(path.join(root, 'bad-base.json')) }).toEqual({ status: 1, written: false });
      expect(badBaseRes.stderr).toContain('not an ancestor of base');

      const noIndex = path.join(root, 'a1-no-index.json');
      const { index: _omit, ...withoutIndex } = a1Obj;
      fs.writeFileSync(noIndex, JSON.stringify(withoutIndex));
      const noIdxRes = snap('no-idx.json', 'a3', 'main', ['--pre', path.join(root, 'a3.json'), '--carry-stopped', noIndex]);
      expect({ status: noIdxRes.status, written: fs.existsSync(path.join(root, 'no-idx.json')) }).toEqual({ status: 1, written: false });
      expect(noIdxRes.stderr).toContain('missing working-tree state');

      const badHead = path.join(root, 'a1-bad-head.json');
      fs.writeFileSync(badHead, JSON.stringify({ ...a1Obj, head: 'not-a-sha' }));
      const badHeadRes = snap('bad-head.json', 'a3', 'main', ['--pre', path.join(root, 'a3.json'), '--carry-stopped', badHead]);
      expect({ status: badHeadRes.status, written: fs.existsSync(path.join(root, 'bad-head.json')) }).toEqual({ status: 1, written: false });
      expect(badHeadRes.stderr).toContain('not a commit in this repository');
    }
  }, 60_000);

  // Value: protects=--carry-stopped recovers across clean base merges when --docs names unchanged ignored generated outputs or tracked symlinks,
  //   while failing closed when an ignored output, symlink target, or forged untracked path changes between Prepare snapshots;
  //   fails_when=unchanged ignored --docs outputs are falsely refused or mutated symlink/ignored targets slip through as edited: {};
  //   why_new=covers ignored generated outputs and tracked symlink target integrity across clean base merges;
  //   seam=gstack-docs-candidate snapshot --carry-stopped; no_claim=-
  test('--carry-stopped handles ignored --docs outputs and tracked symlink targets across clean base merges', () => {
    // 1. Unchanged git-ignored generated output passed to --docs succeeds; modified, omitted, or non-ignored forged outputs fail closed.
    {
      const { root, dir } = cleanRepo();
      fs.writeFileSync(path.join(dir, '.gitignore'), 'dist/\n');
      git(dir, 'add', '.gitignore'); git(dir, 'commit', '-qm', 'ignore dist');
      fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'dist', 'generated.md'), '# Generated v1\n');

      let docsCap = 0;
      const snapDocs = (out: string, id: string, docs: string, extra: string[] = []) =>
        run(dir, 'snapshot', '--out', path.join(root, out), '--audit-id', id, '--mode', 'edit', '--base', 'main', '--docs', docs, '--run', 'r1', ...(extra.includes('--pre') ? [] : ['--broad-cap', path.join(stateDirFor(dir), `docs-cap-${++docsCap}.json`)]), ...extra);

      expect(snapDocs('a1.json', 'a1', 'handbook,dist/generated.md').status).toBe(0);
      git(dir, 'checkout', '-q', 'main');
      fs.writeFileSync(path.join(dir, 'handbook', 'guide.md'), '# Guide from main\n');
      git(dir, 'commit', '-qam', 'main doc update');
      git(dir, 'checkout', '-q', 'feature');
      git(dir, 'merge', '-q', '--no-edit', 'main');

      // Unchanged ignored output succeeds.
      expect(snapDocs('a2-same.json', 'a2', 'handbook,dist/generated.md').status).toBe(0);
      const ok = snapDocs('a2-post-ok.json', 'a2', 'handbook,dist/generated.md', ['--pre', path.join(root, 'a2-same.json'), '--carry-stopped', path.join(root, 'a1.json')]);
      expect(ok.status, ok.stderr).toBe(0);
      const saved = JSON.parse(fs.readFileSync(path.join(root, 'a2-post-ok.json'), 'utf8'));
      expect(saved.earlier).toHaveLength(1);
      expect(saved.earlier[0].edited).toEqual({});

      // Modified ignored output fails closed.
      fs.writeFileSync(path.join(dir, 'dist', 'generated.md'), '# Generated v2 (mutated)\n');
      expect(snapDocs('a2-changed.json', 'a2', 'handbook,dist/generated.md').status).toBe(0);
      const changed = snapDocs('a2-post-changed.json', 'a2', 'handbook,dist/generated.md', ['--pre', path.join(root, 'a2-changed.json'), '--carry-stopped', path.join(root, 'a1.json')]);
      expect({ status: changed.status, written: fs.existsSync(path.join(root, 'a2-post-changed.json')) }).toEqual({ status: 1, written: false });
      expect(changed.stderr).toContain('dist/generated.md');

      // Omitted ignored output in attempt 2 fails closed (cannot verify unchanged).
      expect(snapDocs('a2-omitted.json', 'a2', 'handbook').status).toBe(0);
      const omitted = snapDocs('a2-post-omitted.json', 'a2', 'handbook', ['--pre', path.join(root, 'a2-omitted.json'), '--carry-stopped', path.join(root, 'a1.json')]);
      expect({ status: omitted.status, written: fs.existsSync(path.join(root, 'a2-post-omitted.json')) }).toEqual({ status: 1, written: false });
      expect(omitted.stderr).toContain('dist/generated.md');

      // Forged non-ignored untracked file with identical hashes in both snapshots still fails closed.
      const a1Obj = JSON.parse(fs.readFileSync(path.join(root, 'a1.json'), 'utf8'));
      const a2Obj = JSON.parse(fs.readFileSync(path.join(root, 'a2-same.json'), 'utf8'));
      const fakeSha = 'a'.repeat(40);
      a1Obj.hashes['untracked-forged.md'] = fakeSha;
      a2Obj.hashes['untracked-forged.md'] = fakeSha;
      fs.writeFileSync(path.join(root, 'a1-forged-untracked.json'), JSON.stringify(a1Obj));
      fs.writeFileSync(path.join(root, 'a2-forged-untracked.json'), JSON.stringify(a2Obj));
      const forgedUntracked = snapDocs('a2-post-forged.json', 'a2', 'handbook,dist/generated.md', ['--pre', path.join(root, 'a2-forged-untracked.json'), '--carry-stopped', path.join(root, 'a1-forged-untracked.json')]);
      expect({ status: forgedUntracked.status, written: fs.existsSync(path.join(root, 'a2-post-forged.json')) }).toEqual({ status: 1, written: false });
      expect(forgedUntracked.stderr).toContain('untracked-forged.md');
    }

    // 2. Tracked symlinks: tracked target updated by base merge succeeds; mutated ignored symlink target fails closed.
    if (process.platform !== 'win32') {
      const { root, dir } = cleanRepo();
      fs.writeFileSync(path.join(dir, '.gitignore'), 'dist/\n');
      fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'dist', 'gen.md'), '# Ignored target v1\n');
      fs.symlinkSync('guide.md', path.join(dir, 'handbook', 'tracked-link.md'));
      fs.symlinkSync('../dist/gen.md', path.join(dir, 'handbook', 'ignored-link.md'));
      git(dir, 'add', '.gitignore', 'handbook/tracked-link.md', 'handbook/ignored-link.md');
      git(dir, 'commit', '-qm', 'add tracked symlinks');

      let linkCap = 0;
      const snapDocs = (out: string, id: string, extra: string[] = []) =>
        run(dir, 'snapshot', '--out', path.join(root, out), '--audit-id', id, '--mode', 'edit', '--base', 'main', '--docs', 'handbook', '--run', 'r1', ...(extra.includes('--pre') ? [] : ['--broad-cap', path.join(stateDirFor(dir), `link-cap-${++linkCap}.json`)]), ...extra);

      expect(snapDocs('a1.json', 'a1').status).toBe(0);
      git(dir, 'checkout', '-q', 'main');
      fs.writeFileSync(path.join(dir, 'handbook', 'guide.md'), '# Guide updated on main\n');
      git(dir, 'commit', '-qam', 'main updates tracked symlink target');
      git(dir, 'checkout', '-q', 'feature');
      git(dir, 'merge', '-q', '--no-edit', 'main');

      // Base merge updated guide.md (target of tracked-link.md) while ignored-link.md's target stayed unchanged -> succeeds.
      expect(snapDocs('a2-ok.json', 'a2').status).toBe(0);
      const ok = snapDocs('a2-post-ok.json', 'a2', ['--pre', path.join(root, 'a2-ok.json'), '--carry-stopped', path.join(root, 'a1.json')]);
      expect(ok.status, ok.stderr).toBe(0);
      expect(JSON.parse(fs.readFileSync(path.join(root, 'a2-post-ok.json'), 'utf8')).earlier[0].edited).toEqual({});

      // Mutating ignored symlink target between Prepare snapshots leaves git clean, but MUST fail closed instead of recording edited: {}.
      fs.writeFileSync(path.join(dir, 'dist', 'gen.md'), '# Ignored target v2 (unrecorded edit)\n');
      expect(snapDocs('a2-mutated.json', 'a2').status).toBe(0);
      const mutated = snapDocs('a2-post-mutated.json', 'a2', ['--pre', path.join(root, 'a2-mutated.json'), '--carry-stopped', path.join(root, 'a1.json')]);
      expect({ status: mutated.status, written: fs.existsSync(path.join(root, 'a2-post-mutated.json')) }).toEqual({ status: 1, written: false });
      expect(mutated.stderr).toContain('handbook/ignored-link.md');

      // Forged hash on tracked symlink (different from commit's target blob) fails closed even if unchanged across snapshots.
      const a1Obj = JSON.parse(fs.readFileSync(path.join(root, 'a1.json'), 'utf8'));
      a1Obj.hashes['handbook/tracked-link.md'] = 'b'.repeat(40);
      fs.writeFileSync(path.join(root, 'a1-forged-link.json'), JSON.stringify(a1Obj));
      const forgedLink = snapDocs('a2-post-forged-link.json', 'a2', ['--pre', path.join(root, 'a2-ok.json'), '--carry-stopped', path.join(root, 'a1-forged-link.json')]);
      expect({ status: forgedLink.status, written: fs.existsSync(path.join(root, 'a2-post-forged-link.json')) }).toEqual({ status: 1, written: false });
      expect(forgedLink.stderr).toContain('handbook/tracked-link.md');
    }
  }, 60_000);
});
