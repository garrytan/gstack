/**
 * `gstack-version-bump at <ref>`: the version committed at a ref, read from the
 * version source pinned at that ref. /land-and-deploy Step 3.4 and
 * /landing-report Step 2 used to read `<ref>:VERSION` directly, so a repo
 * pinned to package.json through .gstack/version-path always read as
 * "unavailable: bad version" and the drift check never ran there.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = join(import.meta.dir, '..');
const BIN = join(ROOT, 'bin', 'gstack-version-bump');

let repo: string;
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'vb-at-'));
  git('init', '-q', '-b', 'main');
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

function git(...args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, encoding: 'utf8', timeout: 15_000 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function commit(files: Record<string, string>): string {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(repo, rel, '..'), { recursive: true });
    writeFileSync(join(repo, rel), body);
  }
  git('add', '-A');
  git('commit', '-q', '--allow-empty', '-m', 'c');
  return git('rev-parse', 'HEAD');
}

function at(...args: string[]): { status: number | null; out: string; err: string } {
  const r = spawnSync('bun', [BIN, 'at', ...args], { cwd: repo, encoding: 'utf8', timeout: 30_000 });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

const pkg = (version: string) => JSON.stringify({ name: 'app', version }, null, 2) + '\n';

test('reads VERSION when no pin is committed', () => {
  const sha = commit({ VERSION: '1.2.3.4\n' });
  expect(at(sha)).toMatchObject({ status: 0, out: '1.2.3.4\n' });
});

test('reads a package.json pinned through .gstack/version-path, 3-digit as written', () => {
  const sha = commit({ '.gstack/version-path': 'package.json\n', 'package.json': pkg('0.5.0') });
  expect(at(sha)).toMatchObject({ status: 0, out: '0.5.0\n' });
});

test('reads the pin and the version at the ref, not in the working tree', () => {
  const old = commit({ '.gstack/version-path': 'package.json\n', 'package.json': pkg('0.4.9') });
  commit({ 'package.json': pkg('0.5.0') });
  writeFileSync(join(repo, '.gstack', 'version-path'), 'VERSION\n');
  expect(at(old).out).toBe('0.4.9\n');
  expect(at('HEAD').out).toBe('0.5.0\n');
});

test('no readable version exits 2 with the reason and prints nothing', () => {
  const none = commit({ 'README.md': 'x\n' });
  expect(at(none)).toMatchObject({ status: 2, out: '' });
  expect(at(none).err).toContain('VERSION does not exist');
  const broken = commit({ '.gstack/version-path': 'package.json\n', 'package.json': '{"name":"app"}\n' });
  expect(at(broken)).toMatchObject({ status: 2, out: '' });
  expect(at('no-such-ref')).toMatchObject({ status: 2, out: '' });
});

test('a pin that escapes the repository is refused', () => {
  const sha = commit({ '.gstack/version-path': '../VERSION\n' });
  expect(at(sha)).toMatchObject({ status: 2, out: '' });
});

test('usage errors exit 2', () => {
  commit({ VERSION: '1.2.3.4\n' });
  expect(at().status).toBe(2);
  expect(at('HEAD', 'extra').status).toBe(2);
  expect(at('--ref').status).toBe(2);
});

test('/landing-report Step 2 reads a package.json-pinned repo', () => {
  const tmpl = readFileSync(join(ROOT, 'landing-report', 'SKILL.md.tmpl'), 'utf8');
  const step = tmpl.slice(tmpl.indexOf('## Step 2:'), tmpl.indexOf('## Step 3:'));
  const block = /```bash\n([\s\S]*?)\n```/.exec(step)![1].replaceAll('~/.claude/skills/gstack/bin/gstack-version-bump', BIN);
  commit({ '.gstack/version-path': 'package.json\n', 'package.json': pkg('0.4.9') });
  const origin = join(repo, '..', `${repo.split('/').pop()}-origin.git`);
  spawnSync('git', ['init', '-q', '--bare', origin], { timeout: 15_000 });
  try {
    git('remote', 'add', 'origin', origin);
    git('push', '-q', 'origin', 'main');
    git('checkout', '-q', '-b', 'feature');
    commit({ 'package.json': pkg('0.5.0') });
    const r = spawnSync('bash', ['-c', block], { cwd: repo, encoding: 'utf8', timeout: 60_000, env: { ...process.env, BASE_BRANCH: 'main' } });
    expect(r.stdout).toContain('origin/main VERSION: 0.4.9');
    expect(r.stdout).toContain('branch HEAD VERSION: 0.5.0');
  } finally {
    rmSync(origin, { recursive: true, force: true });
  }
});
