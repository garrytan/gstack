/**
 * `gstack-version-bump at <ref>`: read the version committed at a git ref from
 * the version source pinned at that ref (.gstack/version-path, else VERSION).
 * Covers CLI edge cases, versionAtRef ref/path hardening.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { versionAtRef } from '../lib/restamp';

const ROOT = join(import.meta.dir, '..');
const BIN = join(ROOT, 'bin', 'gstack-version-bump');

let repo: string;
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'gvb-at-'));
  git('init', '-q', '-b', 'main');
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

function git(...args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 15_000,
  });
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

function at(args: string[] = [], cwd = repo): { status: number | null; out: string; err: string } {
  const r = spawnSync('bun', [...bunIsolationArgs(), BIN, 'at', ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

const pkg = (version: string) => JSON.stringify({ name: 'app', version }, null, 2) + '\n';

describe('gstack-version-bump at <ref>', () => {
  test('reads VERSION when no pin is committed', () => {
    const sha = commit({ VERSION: '1.2.3.4\n' });
    expect(at([sha])).toMatchObject({ status: 0, out: '1.2.3.4\n' });
  });

  test('reads a package.json pinned through .gstack/version-path (root and nested)', () => {
    const rootPin = commit({ '.gstack/version-path': 'package.json\n', 'package.json': pkg('0.5.0') });
    expect(at([rootPin])).toMatchObject({ status: 0, out: '0.5.0\n' });

    const nestedPin = commit({
      '.gstack/version-path': 'packages/web/package.json\r\n',
      'packages/web/package.json': pkg('2.3.4'),
    });
    expect(at([nestedPin])).toMatchObject({ status: 0, out: '2.3.4\n' });
  });

  test('normalizes leading and internal ./ in .gstack/version-path even from a subdirectory', () => {
    commit({
      '.gstack/version-path': './package.json\n',
      'package.json': pkg('0.8.1'),
      'sub/file.txt': 'ok\n',
    });
    expect(at(['HEAD'], join(repo, 'sub'))).toMatchObject({ status: 0, out: '0.8.1\n' });

    const innerDot = commit({
      '.gstack/version-path': 'packages/./web/package.json\n',
      'packages/web/package.json': pkg('0.9.2'),
    });
    expect(at([innerDot])).toMatchObject({ status: 0, out: '0.9.2\n' });
    expect(at(['--with-path', innerDot])).toMatchObject({ status: 0, out: '0.9.2\tpackages/web/package.json\n' });

    const spaced = commit({
      '.gstack/version-path': 'apps/my app/package.json\n',
      'apps/my app/package.json': pkg('1.0.1'),
    });
    expect(at(['--with-path', spaced])).toMatchObject({ status: 0, out: '1.0.1\tapps/my app/package.json\n' });
  });

  test('blank .gstack/version-path falls back to VERSION', () => {
    const sha = commit({ '.gstack/version-path': '   \n', VERSION: '3.1.4.0\n' });
    expect(at([sha])).toMatchObject({ status: 0, out: '3.1.4.0\n' });
  });

  test('reads the pin and the version at the ref, not in the working tree', () => {
    const old = commit({ '.gstack/version-path': 'package.json\n', 'package.json': pkg('0.4.9') });
    commit({ 'package.json': pkg('0.5.0') });
    writeFileSync(join(repo, '.gstack', 'version-path'), 'VERSION\n');
    expect(at([old])).toMatchObject({ status: 0, out: '0.4.9\n' });
    expect(at(['HEAD'])).toMatchObject({ status: 0, out: '0.5.0\n' });
  });

  test('no readable version exits 2 with the reason and prints nothing', () => {
    const none = commit({ 'README.md': 'x\n' });
    expect(at([none])).toMatchObject({ status: 2, out: '' });
    expect(at([none]).err).toContain('VERSION does not exist');

    const broken = commit({ '.gstack/version-path': 'package.json\n', 'package.json': '{"name":"app"}\n' });
    expect(at([broken])).toMatchObject({ status: 2, out: '' });

    const invalid = commit({ '.gstack/version-path': 'package.json\n', 'package.json': pkg('0.5.0-beta.1') });
    expect(at([invalid])).toMatchObject({ status: 2, out: '' });

    const trailingSlash = commit({ '.gstack/version-path': 'VERSION/\n', VERSION: '1.2.3.4\n' });
    expect(at([trailingSlash])).toMatchObject({ status: 2, out: '' });

    const missingRef = at(['no-such-ref']);
    expect(missingRef).toMatchObject({ status: 2, out: '' });
    expect(missingRef.err).toContain('unknown ref');
  });

  test('escaping or invalid pins are refused', () => {
    const badPins = [
      '../VERSION',
      'packages/../../VERSION',
      './../VERSION',
      '/etc/passwd',
      '//etc/passwd',
      'C:\\Windows\\win.ini',
      'C:/Windows/win.ini',
      './C:/pkg/VERSION',
      '\\\\server\\share\\package.json',
      '.',
      './',
    ];
    for (const pin of badPins) {
      const sha = commit({ '.gstack/version-path': `${pin}\n` });
      const res = at([sha]);
      expect(res).toMatchObject({ status: 2, out: '' });
      expect(res.err).toContain('escapes the repository');
    }
  });

  test('usage errors and unsafe refs exit 2 with no stdout', () => {
    commit({ VERSION: '1.2.3.4\n' });
    for (const bad of [[], [''], ['--with-path'], ['--with-path', '--with-path', 'HEAD'], ['HEAD', 'extra'], ['--ref'], ['-p'], ['--format=%H'], ['HEAD:VERSION'], ['HEAD main']]) {
      expect(at(bad)).toMatchObject({ status: 2, out: '' });
    }
    expect(versionAtRef(repo, '-p')).toEqual({ error: 'invalid ref (-p)' });
    expect(versionAtRef(repo, '--format=%H')).toEqual({ error: 'invalid ref (--format=%H)' });
    expect(versionAtRef(repo, '')).toEqual({ error: 'invalid ref ()' });
    expect(versionAtRef(repo, 'HEAD:VERSION')).toEqual({ error: 'invalid ref (HEAD:VERSION)' });
  });
});
