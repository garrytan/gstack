import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function git(cwd: string, ...args: string[]) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 10_000 });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}

/** Step 1 item 1's commands from the /review template, run in order, with `<base>` bound. */
function stepOneBlock(base: string): string {
  const body = fs.readFileSync(path.join(ROOT, 'review/SKILL.md.tmpl'), 'utf8');
  const start = body.indexOf('1. `[ "${GSTACK_OFFLINE:-0}" = 0 ]');
  if (start < 0) throw new Error('Step 1 item 1 offline guard moved');
  const item = body.slice(start, body.indexOf('\n2. ', start));
  const commands = [...item.matchAll(/`(\[ "\$\{GSTACK_OFFLINE:-0\}" = 0 \] [^`]+|DIFF_BASE=[^`]+)`/g)].map(m => m[1]!);
  if (commands.length !== 2) throw new Error('Step 1 item 1 commands moved');
  return commands.join('\n').replaceAll('<base>', base);
}

function clone() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-base-refresh-')));
  roots.push(root);
  const upstream = path.join(root, 'upstream');
  git(root, 'init', '-q', '-b', 'main', upstream);
  git(upstream, 'config', 'user.email', 't@t'); git(upstream, 'config', 'user.name', 't'); git(upstream, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(upstream, 'app.ts'), 'export const a = 1;\n');
  git(upstream, 'add', '.'); git(upstream, 'commit', '-qm', 'base');
  const repo = path.join(root, 'repo');
  git(root, 'clone', '-q', upstream, repo);
  git(repo, 'config', 'user.email', 't@t'); git(repo, 'config', 'user.name', 't'); git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'checkout', '-qb', 'feature');
  fs.writeFileSync(path.join(repo, 'app.ts'), 'export const a = 2;\n');
  git(repo, 'commit', '-qam', 'change');
  return { root, repo };
}

const run = (cwd: string, script: string, extraEnv?: Record<string, string>) =>
  spawnSync('bash', ['-c', script], { cwd, env: { ...process.env, GSTACK_OFFLINE: '0', ...extraEnv }, encoding: 'utf8', timeout: 20_000 });

describe('/review Step 1 base refresh', () => {
  test('a failed fetch reports stale base coverage and still finds the diff', () => {
    // E4: under Codex's read-only .git, `git fetch && merge-base && diff --stat` stopped at the fetch,
    // so the empty output read as "Nothing to review".
    const { repo } = clone();
    git(repo, 'remote', 'set-url', 'origin', path.join(repo, 'no-such-remote'));
    const result = run(repo, stepOneBlock('main'));
    const rev = git(repo, 'rev-parse', '--short', 'origin/main');
    expect(result.stdout).toContain(`BASE_REFRESH: stale ${rev}`);
    expect(result.stdout).toMatch(/app\.ts \| 2 \+-/);
  });

  test('a working fetch reports fresh coverage and the same diff', () => {
    const { repo } = clone();
    const result = run(repo, stepOneBlock('main'));
    expect(result.stdout).toContain('BASE_REFRESH: fresh');
    expect(result.stdout).toMatch(/app\.ts \| 2 \+-/);
  });

  test('offline repo with no origin remote falls back to local base ref without failing', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-base-offline-')));
    roots.push(root);
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 't@t');
    git(root, 'config', 'user.name', 't');
    git(root, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(root, 'app.ts'), 'export const a = 1;\n');
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'base');
    git(root, 'checkout', '-qb', 'feature');
    fs.writeFileSync(path.join(root, 'app.ts'), 'export const a = 2;\n');
    git(root, 'commit', '-qam', 'change');
    const rev = git(root, 'rev-parse', '--short', 'main');
    const result = run(root, stepOneBlock('main'));
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain(`BASE_REFRESH: stale ${rev}`);
    expect(result.stdout).toMatch(/app\.ts \| 2 \+-/);
  });

  test.skipIf(process.platform === 'win32')(
    'offline repo with no origin remote never invokes git fetch (PATH shim proof)',
    () => {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-base-nofetch-')));
      roots.push(root);
      const repo = path.join(root, 'repo');
      git(root, 'init', '-q', '-b', 'main', repo);
      git(repo, 'config', 'user.email', 't@t');
      git(repo, 'config', 'user.name', 't');
      git(repo, 'config', 'commit.gpgsign', 'false');
      fs.writeFileSync(path.join(repo, 'app.ts'), 'export const a = 1;\n');
      git(repo, 'add', '.');
      git(repo, 'commit', '-qm', 'base');
      git(repo, 'checkout', '-qb', 'feature');
      fs.writeFileSync(path.join(repo, 'app.ts'), 'export const a = 2;\n');
      git(repo, 'commit', '-qam', 'change');

      const origPath = process.env.PATH ?? '';
      const realGit = spawnSync('which', ['git'], { encoding: 'utf8', timeout: 10_000 }).stdout.trim();
      expect(realGit.length).toBeGreaterThan(0);
      const shQuote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
      const shimDir = path.join(root, 'shim-bin');
      const logFile = path.join(root, 'git-subcommands.log');
      fs.mkdirSync(shimDir);
      fs.writeFileSync(
        path.join(shimDir, 'git'),
        `#!/usr/bin/env bash\necho "$1" >> ${shQuote(logFile)}\nPATH=${shQuote(origPath)} exec ${shQuote(realGit)} "$@"\n`,
        { mode: 0o755 },
      );

      const env = { ...process.env, PATH: `${shimDir}:${origPath}`, GSTACK_OFFLINE: '0' };
      const result = spawnSync('bash', ['-c', stepOneBlock('main')], { cwd: repo, env, encoding: 'utf8', timeout: 20_000 });
      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      const rev = git(repo, 'rev-parse', '--short', 'main');
      expect(result.stdout).toContain(`BASE_REFRESH: stale ${rev}`);
      expect(result.stdout).toMatch(/app\.ts \| 2 \+-/);

      const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n');
      expect(calls).toContain('remote');
      expect(calls).toContain('rev-parse');
      expect(calls).toContain('merge-base');
      expect(calls).toContain('diff');
      expect(calls).not.toContain('fetch');
    },
    25_000,
  );

  test.skipIf(process.platform === 'win32')(
    'offline run with origin configured (GSTACK_OFFLINE=1) skips git fetch and still reports stale coverage',
    () => {
      const { root, repo } = clone();
      const origPath = process.env.PATH ?? '';
      const realGit = spawnSync('which', ['git'], { encoding: 'utf8', timeout: 10_000 }).stdout.trim();
      expect(realGit.length).toBeGreaterThan(0);
      const shQuote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
      const shimDir = path.join(root, 'shim-bin');
      const logFile = path.join(root, 'git-subcommands.log');
      fs.mkdirSync(shimDir);
      fs.writeFileSync(
        path.join(shimDir, 'git'),
        `#!/usr/bin/env bash\necho "$1" >> ${shQuote(logFile)}\nPATH=${shQuote(origPath)} exec ${shQuote(realGit)} "$@"\n`,
        { mode: 0o755 },
      );

      const env = { ...process.env, PATH: `${shimDir}:${origPath}`, GSTACK_OFFLINE: '1' };
      const result = spawnSync('bash', ['-c', stepOneBlock('main')], { cwd: repo, env, encoding: 'utf8', timeout: 20_000 });
      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      const rev = git(repo, 'rev-parse', '--short', 'origin/main');
      expect(result.stdout).toContain(`BASE_REFRESH: stale ${rev}`);
      expect(result.stdout).toMatch(/app\.ts \| 2 \+-/);

      const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n');
      expect(calls).toContain('rev-parse');
      expect(calls).toContain('merge-base');
      expect(calls).toContain('diff');
      expect(calls).not.toContain('fetch');
      expect(calls).not.toContain('remote');
    },
    25_000,
  );

  test('the review guards git fetch for offline/no-origin repos and reports stale coverage instead of stopping', () => {
    const tmpl = fs.readFileSync(path.join(ROOT, 'review/SKILL.md.tmpl'), 'utf8');
    const claude = fs.readFileSync(path.join(ROOT, 'review/SKILL.md'), 'utf8');
    expect(Buffer.byteLength(claude, 'utf8')).toBeLessThanOrEqual(12_000);

    for (const [label, raw] of [['template', tmpl], ['claude', claude]] as const) {
      const body = raw.replace(/\s+/g, ' ');
      expect(body, label).toContain('[ "${GSTACK_OFFLINE:-0}" = 0 ] && git remote get-url origin >/dev/null 2>&1 && git fetch -q origin <base>');
      expect(body, label).toContain('(offline: `GSTACK_OFFLINE=1`)');
      expect(body, label).toContain('`stale` is not an empty diff: continue; report `Base coverage: stale at <revision>`.');
      expect(body, label).toContain('--finish <token>');
      expect(body, label).not.toContain('--finish edge-case-audit');
      expect(body, label).not.toContain('Run `git fetch origin <base>');
      expect(body, label).not.toContain('git fetch origin <base> --quiet && DIFF_BASE=');
    }
  });
});
