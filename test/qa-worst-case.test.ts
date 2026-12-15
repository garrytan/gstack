import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO = path.resolve(import.meta.dir, '..');
const read = (rel: string) => fs.readFileSync(path.join(REPO, rel), 'utf8');
const SECTION = read('qa/sections/worst-case.md');
const VALUES = read('qa/references/worst-case-values.md');

function bashBlock(marker: string): string {
  const blocks = [...SECTION.matchAll(/```bash\n([\s\S]*?)```/g)].map(m => m[1]).filter(b => b.includes(marker));
  expect(blocks).toHaveLength(1);
  return blocks[0];
}

describe('worst-case data pass wiring', () => {
  test('both skills reach the one shared section, and only in worst-case mode', () => {
    const qa = read('qa/SKILL.md');
    const qaOnly = read('qa-only/SKILL.md');
    const manifest = JSON.parse(read('qa/sections/manifest.json')).sections.map((s: { id: string }) => s.id);
    expect(manifest).toContain('worst-case');
    expect(qa).toContain('**Worst-case mode only** (other runs skip this pointer)');
    expect(qa).toMatch(/STOP\.\*\* Before running a worst-case data pass[^\n]*Read `sections\/worst-case\.md`/);
    expect(qa).toContain('  - worst-case data\n');
    expect(qaOnly).toMatch(/## Worst-case data \(conditional\)[\s\S]*Read `sections\/worst-case\.md` relative to the installed `qa`/);
    expect(qaOnly).toContain('the tree must not change');
  });

  test('data enters only through mock layers, and live-only data stops with exact options', () => {
    expect(SECTION).toContain('Never write it to a database (local, shared or production)');
    expect(SECTION).toContain('never send it to a remote API');
    expect(SECTION).toContain('a database\n  seed file included');
    expect(SECTION).not.toContain('fixture or seed file');
    expect(SECTION).toMatch(/A\) add a small dev-only mock at the fetch boundary, B\) skip\s+the worst-case pass and report why\. \/qa-only skips and reports why\. Never inject into a\s+live-backed page/);
    expect(SECTION).not.toContain('inject the data in the browser only');
    expect(SECTION).toContain('Never fake a state by editing markup');
  });

  test('the switch is dev-only, URL-driven and never depends on the variant switcher', () => {
    expect(SECTION).toContain('`?qa-data=demo|worst-case|empty|one|many`');
    expect(SECTION).toContain('production build must not\ncontain the fixture');
    expect(SECTION).toContain('never add the switcher for this pass alone');
  });

  test('the report groups, decision ids and checks are all present', () => {
    for (const phrase of ['**Broken:**', '**Ugly:**', '**Fragile:**', '**Decisions for you**', '**Held up**', '320 px', '200% zoom', 'dark mode', 'RTL', '--scope app --full-house']) {
      expect(SECTION).toContain(phrase);
    }
    expect(SECTION).toContain('reads `wc-7k2q: 1b 2a` and cannot collide with another open ask');
    expect(SECTION).toContain('Emulation.setEmulatedMedia');
    expect(SECTION).toContain('pg.emulateMedia({ colorScheme: "dark" })');
    expect(SECTION).not.toContain('pg._sendToTarget');
  });

  test('every email and URL in the values reference uses a domain that never resolves', () => {
    const hosts = [...VALUES.matchAll(/(?:@|https:\/\/)([a-z0-9.\-\u00c0-\u024f]+)/gi)].map(m => m[1]);
    expect(hosts.length).toBeGreaterThan(5);
    for (const host of hosts) expect(host.endsWith('example.test')).toBe(true);
  });
});

describe.skipIf(process.platform === 'win32')('/qa-only worst-case leaves the working tree unchanged', () => {
  const ROOT = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'qa-worst-case-'));
  afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));
  const IDENTITY = { GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.com', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.com' };
  const REPORT = '.gstack/qa-reports/run-20261130T000000Z';

  function product(withGit = true) {
    const root = fs.mkdtempSync(path.join(ROOT, 'app-'));
    const git = (...args: string[]) => {
      const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 10_000, env: { ...process.env, ...IDENTITY } });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout;
    };
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/members.json'), '[{"name":"Kalani","email":"kalani@example.test"}]\n');
    fs.writeFileSync(path.join(root, 'src/MemberRow.tsx'), 'export const MemberRow = () => null;\n');
    if (withGit) {
      git('init', '-q');
      git('add', '.');
      git('commit', '-q', '-m', 'seed');
    }
    const run = (script: string, tmpdir: string) => {
      const r = spawnSync('bash', ['-c', script], { cwd: root, encoding: 'utf8', timeout: 10_000, env: { ...process.env, TMPDIR: tmpdir, GIT_CEILING_DIRECTORIES: ROOT } });
      expect(r.error).toBeUndefined();
      return r.stdout.trim();
    };
    const scratch = (tmpdir: string) => run(bashBlock('WORST_CASE_SCRATCH: $_WC_REAL'), tmpdir);
    const check = () => run(bashBlock('WORST_CASE_TREE'), ROOT);
    const writeReport = () => {
      fs.mkdirSync(path.join(root, REPORT, 'screenshots'), { recursive: true });
      fs.writeFileSync(path.join(root, REPORT, 'qa-report-localhost-2026-11-30.md'), '# report\n');
      fs.writeFileSync(path.join(root, REPORT, 'screenshots/worst-case-320.png'), 'png');
    };
    return { root, git, scratch, check, writeReport };
  }

  function started(app: ReturnType<typeof product>) {
    const line = app.scratch(ROOT);
    expect(line).toStartWith('WORST_CASE_SCRATCH: /');
    const dir = line.slice('WORST_CASE_SCRATCH: '.length);
    expect(dir.startsWith(fs.realpathSync(app.root) + path.sep)).toBe(false);
    fs.writeFileSync(path.join(dir, 'members.worst-case.json'), '[{"name":"Zoë Łukasiewicz-Øvergård"}]\n');
    return dir;
  }

  test('a report-only pass that writes only its report and scratch fixture is unchanged', () => {
    const app = product();
    started(app);
    app.writeReport();
    expect(app.check()).toBe('WORST_CASE_TREE: unchanged');
  });

  test('a tracked source edit is caught', () => {
    const app = product();
    started(app);
    app.writeReport();
    fs.appendFileSync(path.join(app.root, 'src/members.json'), '[]\n');
    expect(app.check()).toBe('WORST_CASE_TREE: CHANGED');
  });

  test('a fixture left in the repository is caught', () => {
    const app = product();
    started(app);
    fs.writeFileSync(path.join(app.root, 'src/members.worst-case.json'), '[]\n');
    expect(app.check()).toBe('WORST_CASE_TREE: CHANGED');
  });

  test('a scratch folder that would land inside the repository is refused and removed', () => {
    const app = product();
    const inside = path.join(app.root, 'tmp');
    fs.mkdirSync(inside);
    expect(app.scratch(inside)).toBe('WORST_CASE_SCRATCH: refused (inside the repository; set TMPDIR outside it)');
    expect(fs.readdirSync(inside)).toEqual([]);
    fs.rmdirSync(inside);
    expect(app.check()).toBe('WORST_CASE_TREE: unavailable (no snapshot from this run)');
    expect(app.git('status', '--porcelain=v1', '--untracked-files=all')).toBe('');
  });

  test('a further edit to a file that was already modified or untracked is caught', () => {
    for (const file of ['src/members.json', 'notes.txt']) {
      const app = product();
      fs.appendFileSync(path.join(app.root, file), 'before\n');
      started(app);
      fs.appendFileSync(path.join(app.root, file), 'during\n');
      expect(app.check()).toBe('WORST_CASE_TREE: CHANGED');
    }
  });

  test('outside git the tree is reported unavailable, never unchanged', () => {
    const app = product(false);
    started(app);
    expect(app.check()).toBe('WORST_CASE_TREE: unavailable (not a git repository)');
  });

  test('a scratch folder that is a symlink is refused', () => {
    const app = product();
    const tmp = fs.mkdtempSync(path.join(ROOT, 'tmp-'));
    const dir = app.scratch(tmp).slice('WORST_CASE_SCRATCH: '.length);
    fs.rmSync(dir, { recursive: true });
    fs.symlinkSync(fs.mkdtempSync(path.join(ROOT, 'other-')), dir);
    expect(app.scratch(tmp)).toBe('WORST_CASE_SCRATCH: unavailable (not created, a symlink or not yours)');
  });

  test('untracked nested repos and directory symlinks do not hide a later untracked edit', () => {
    for (const make of [
      (root: string) => spawnSync('git', ['init', '-q', path.join(root, 'aa')], { timeout: 10_000 }),
      (root: string) => fs.symlinkSync(fs.mkdtempSync(path.join(ROOT, 'dir-')), path.join(root, 'alink')),
    ]) {
      const app = product();
      make(app.root);
      fs.writeFileSync(path.join(app.root, 'zz.txt'), 'one\n');
      started(app);
      fs.writeFileSync(path.join(app.root, 'zz.txt'), 'two\n');
      expect(app.check()).toBe('WORST_CASE_TREE: CHANGED');
    }
  });

  test('a fixture committed during the run is caught', () => {
    const app = product();
    started(app);
    fs.writeFileSync(path.join(app.root, 'src/members.worst-case.json'), '[]\n');
    app.git('add', '.');
    app.git('commit', '-q', '-m', 'fixture');
    expect(app.git('status', '--porcelain=v1', '--untracked-files=all')).toBe('');
    expect(app.check()).toBe('WORST_CASE_TREE: CHANGED');
  });
});
