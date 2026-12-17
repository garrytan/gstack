/**
 * Scale and parity regressions for lib/diff-scope.ts and bin/gstack-diff-scope:
 * proves 250k+ changed/deleted paths classify in a few seconds instead of hitting
 * the 60 s timeout in gstack-review-plan and lib/ship-receipt-depth.ts.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import {
  classifyScopePaths,
  diffTouchesTaggedLines,
  formatScopeOutput,
  isAuthPath,
  isDataFile,
  runDiffScope,
  templateTaggedLines,
} from '../lib/diff-scope';

const ROOT = path.resolve(import.meta.dir, '..');
const DIFF_SCOPE_LIB = path.join(ROOT, 'lib', 'diff-scope.ts');
const DIFF_SCOPE_BIN = path.join(ROOT, 'bin', 'gstack-diff-scope');
const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe('lib/diff-scope pure classification and 250k-path scale', () => {
  // Value: protects=lib/diff-scope preserves every category, _data_file, _auth_path, and top-50 unmatched rule;
  //   fails_when=porting the bash classifier drops a category or auth/data exception; seam=lib/diff-scope.ts
  test('classifies categories, data exceptions, auth boundaries, and bounded unmatched samples accurately', () => {
    expect(isDataFile('docs/benchmarks/recovered-sessions.jsonl')).toBe(true);
    expect(isDataFile('config/session.json')).toBe(false);
    expect(isDataFile('.github/data.json')).toBe(false);
    expect(isAuthPath('docs/author-spec.md')).toBe(false);
    expect(isAuthPath('src/coauthors.ts')).toBe(false);
    expect(isAuthPath('src/useAuth.ts')).toBe(true);
    expect(isAuthPath('src/HTTPAuthorization.ts')).toBe(true);

    const mixed = classifyScopePaths([
      'docs/benchmarks/run-1/recovered-sessions.jsonl',
      'App/Review/ReviewView.swift',
      'Package.swift',
      'db/data/20261205_backfill.rb',
      'openapi.yaml',
      'pkg/test_store.py',
    ]);
    expect(mixed.flags).toEqual({
      frontend: true,
      backend: true,
      prompts: false,
      tests: true,
      docs: false,
      config: true,
      migrations: true,
      api: true,
      auth: false,
    });
    expect(formatScopeOutput(mixed).exitCode).toBe(0);

    // Top-50 sorted unique unmatched sample stays bounded even on 250k unmatched files.
    const unmatchedPaths = Array.from({ length: 60 }, (_, i) => `weird/item-${String(59 - i).padStart(3, '0')}.xyz`);
    unmatchedPaths.push('weird/item-000.xyz');
    const uRes = classifyScopePaths(unmatchedPaths);
    const uOut = formatScopeOutput(uRes);
    expect(uOut.exitCode).toBe(2);
    expect(uRes.unmatchedSample).toHaveLength(50);
    expect(uRes.unmatchedSample[0]).toBe('weird/item-000.xyz');
    expect(uRes.unmatchedSample[49]).toBe('weird/item-049.xyz');
    expect(uOut.stdout).toContain('SCOPE_ERROR=unmatched');

    // Multiline tagged-template line detection matches hunk edits inside templates only.
    const src = [
      'import { html } from "lit";',
      'export const a = html`',
      '  <div>${x}</div>',
      '`;',
      'export const b = 1;',
    ].join('\n');
    const tagged = templateTaggedLines(src);
    expect([...tagged]).toEqual([2, 3, 4]);
    expect(diffTouchesTaggedLines('@@ -3 +3 @@\n-old\n+new', tagged, tagged)).toBe(true);
    expect(diffTouchesTaggedLines('@@ -5 +5 @@\n-old\n+new', tagged, tagged)).toBe(false);
  });

  // Value: protects=250k+ excluded-path diffs finish classifying in milliseconds instead of timing out at 60 s;
  //   fails_when=per-path regex or array accumulation degrades on 250k+ paths; seam=lib/diff-scope.ts CLI stdin stream
  test('classifies 250,000 synthetic paths via pure API and NUL-delimited stdin stream in under 5 s', () => {
    const N = 250_000;
    const synthetic: string[] = new Array(N + 3);
    for (let i = 0; i < N; i++) {
      synthetic[i] = `docs/benchmarks/run-${String(i % 250).padStart(3, '0')}/trials/trial-${String(i).padStart(6, '0')}/session.jsonl`;
    }
    synthetic[N] = 'src/app.ts';
    synthetic[N + 1] = 'docs/guide.md';
    synthetic[N + 2] = 'test/app.test.ts';

    const tPure = Date.now();
    const res = classifyScopePaths(synthetic);
    const pureMs = Date.now() - tPure;
    expect(pureMs).toBeLessThan(5_000);
    expect(res.fileCount).toBe(N + 3);
    expect(res.flags).toMatchObject({
      frontend: false,
      backend: true,
      docs: true,
      tests: true,
      auth: false,
      migrations: false,
    });

    // Stream the same 250k NUL-delimited paths through the lib/diff-scope.ts CLI.
    const payload = Buffer.from(synthetic.join('\0') + '\0', 'utf8');
    const tCli = Date.now();
    const cli = spawnSync(process.execPath, [...bunIsolationArgs(), DIFF_SCOPE_LIB], {
      input: payload,
      encoding: 'utf8',
      timeout: 30_000,
    });
    const cliMs = Date.now() - tCli;
    expect(cli.status, cli.stderr).toBe(0);
    expect(cliMs).toBeLessThan(10_000);
    expect(cli.stdout).toContain('SCOPE_BACKEND=true');
    expect(cli.stdout).toContain('SCOPE_DOCS=true');
    expect(cli.stdout).toContain('SCOPE_TESTS=true');
    expect(cli.stdout).toContain('SCOPE_AUTH=false');
    expect(cli.stdout).not.toContain('SCOPE_ERROR');
  }, 60_000);
});

describe.skipIf(process.platform === 'win32')('bin/gstack-diff-scope end-to-end scale on real git repo', () => {
  // Value: protects=bin/gstack-diff-scope completes well under 60 s on tens of thousands of deleted files (both live and --head);
  //   fails_when=bash per-file loops or git rename detection stall large deletion diffs; seam=bin/gstack-diff-scope + git fast-import
  test('finishes in a few seconds on a 50,000-deleted-file commit without writing 50k files to disk', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diff-scope-scale-'));
    dirs.push(dir);
    const git = (args: string[], input?: string) => {
      const r = spawnSync('git', args, { cwd: dir, input, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
      if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
      return r.stdout;
    };
    git(['init', '-q', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    git(['config', 'commit.gpgsign', 'false']);

    const blob = (mark: number, body: string) => `blob\nmark :${mark}\ndata ${Buffer.byteLength(body, 'utf8')}\n${body}\n`;
    const chunks: string[] = [
      blob(1, '{"ok":true}\n'),
      blob(2, 'export const v = 1;\n'),
      blob(3, 'export const v = 2;\n'),
      'commit refs/heads/main\nmark :10\ncommitter Test <test@example.com> 1700000000 +0000\ndata 4\nbase\n',
      'M 100644 :2 src/app.ts\n',
    ];
    for (let i = 0; i < 50_000; i++) {
      chunks.push(`M 100644 :1 docs/benchmarks/run-${String(i % 100).padStart(3, '0')}/trials/t${String(i).padStart(5, '0')}.jsonl\n`);
    }
    chunks.push('\ncommit refs/heads/feat\nmark :11\ncommitter Test <test@example.com> 1700000001 +0000\ndata 4\nfeat\nfrom :10\ndeleteall\nM 100644 :3 src/app.ts\n\ndone\n');
    git(['fast-import', '--quiet'], chunks.join(''));
    git(['checkout', '-q', 'feat']);
    const head = git(['rev-parse', 'HEAD']).trim();

    const tLive = Date.now();
    const live = spawnSync('bash', [DIFF_SCOPE_BIN, 'main'], { cwd: dir, encoding: 'utf8', timeout: 30_000 });
    const liveMs = Date.now() - tLive;
    expect(live.status, live.stderr).toBe(0);
    expect(liveMs).toBeLessThan(15_000);
    expect(live.stdout).toContain('SCOPE_BACKEND=true');
    expect(live.stdout).toContain('SCOPE_FRONTEND=false');
    expect(live.stdout).not.toContain('SCOPE_ERROR');

    const tHead = Date.now();
    const ranged = spawnSync('bash', [DIFF_SCOPE_BIN, 'main', '--head', head], { cwd: dir, encoding: 'utf8', timeout: 30_000 });
    const headMs = Date.now() - tHead;
    expect(ranged.status, ranged.stderr).toBe(0);
    expect(headMs).toBeLessThan(15_000);
    expect(ranged.stdout).toBe(live.stdout);

    const nativeLive = runDiffScope(['main'], { cwd: dir });
    expect(nativeLive.exitCode).toBe(0);
    expect(nativeLive.stdout).toBe(live.stdout);

    const nativeHead = runDiffScope(['main', '--head', head], { cwd: dir });
    expect(nativeHead.exitCode).toBe(0);
    expect(nativeHead.stdout).toBe(ranged.stdout);
  }, 60_000);
});
