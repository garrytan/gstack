/**
 * GST-4003: whole-diff readers no longer stop at a pipe's maxBuffer. gitDiffInParts has git write to a private file and hands
 * the output back in whole-file parts; the secrets check (lib/pregate/checks/secrets.ts) and gstack-banned-terms parse each
 * part, and must get exactly what parsing the whole text gave them, past any single-read limit.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { gitDiffInParts, gitDiffLines, gitDiffPatchId, mergeParts } from '../lib/diff-parts';
import { addedLines as bannedAdded } from '../lib/banned-terms';
import { addedLines, parseAddedLineNumbers, parseAddedLines, parsePostimages } from '../lib/pregate/checks/secrets';
import type { PregateContext } from '../lib/pregate/types';

/** An empty global git config (os.devNull is not a file git can read on Windows). */
const EMPTY_CONFIG = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gitcfg-')), 'config');
fs.writeFileSync(EMPTY_CONFIG, '');
afterAll(() => fs.rmSync(path.dirname(EMPTY_CONFIG), { recursive: true, force: true }));

let root = '';
let base = '';
const env = { ...process.env, GIT_CONFIG_GLOBAL: EMPTY_CONFIG, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'F', GIT_AUTHOR_EMAIL: 'f@example.test', GIT_COMMITTER_NAME: 'F', GIT_COMMITTER_EMAIL: 'f@example.test' };
const git = (...args: string[]) => {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', env, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
};
const put = (rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const DIFF = ['diff', '--text', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '--unified=0', '--diff-filter=ACMR'];

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'diff-parts-')));
  git('init', '-q', '-b', 'main');
  put('keep.py', 'a = 1\nb = 2\n');
  put('old.txt', 'old\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  base = git('rev-parse', 'HEAD').trim();
  for (let i = 0; i < 120; i++) put(`results/run-${i % 7}/case-${i}.jsonl`, Array.from({ length: 40 }, (_, j) => JSON.stringify({ i, j, note: 'x'.repeat(j * 3) })).join('\n') + '\n');
  put('results/big.log', Array.from({ length: 30_000 }, (_, j) => `step ${j} ok`).join('\n') + '\n');
  put('notes/fake-header.md', 'diff --git a/x b/x\n+++ b/fake\n@@ -1 +1 @@\n');
  put('docs/é tudes.md', '# études\n');
  put('keep.py', 'a = 1\nsecret = "x"\nb = 2\n');
  put('old.txt', 'old\nnew\n');
  git('add', '-A');
  git('commit', '-qm', 'branch');
});
afterAll(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); });

const parts = (args: string[], partBytes: number) => {
  const out: string[] = [];
  const r = gitDiffInParts(args, { cwd: root, timeout: 60_000, env }, p => out.push(p), partBytes);
  return { r, out };
};

describe('gitDiffInParts', () => {
  test('the parts are git\'s output byte for byte, each after the first starting at a file header', () => {
    const whole = git(...DIFF, base, '--');
    for (const size of [7, 64, 257, 4096, 1 << 20]) {
      const { r, out } = parts([...DIFF, base, '--'], size);
      expect(r).toEqual({ ok: true });
      expect(out.join('')).toBe(whole);
      for (const p of out.slice(1)) expect(p.startsWith('diff --')).toBe(true);
    }
    expect(parts([...DIFF, base, '--'], 257).out.length).toBeGreaterThan(100);
  }, 60_000);

  test('every per-file parser folded over the parts gives what it gave on the whole text', () => {
    const whole = git(...DIFF, base, '--');
    const fold = <T>(parse: (s: string) => Map<string, T[]>) => { const m = new Map<string, T[]>(); parts([...DIFF, base, '--'], 300).out.forEach(p => mergeParts(m, parse(p))); return [...m]; };
    expect(fold(parseAddedLines)).toEqual([...parseAddedLines(whole)]);
    expect(fold(parseAddedLineNumbers)).toEqual([...parseAddedLineNumbers(whole)]);
    expect(fold(bannedAdded)).toEqual([...bannedAdded(whole)]);
    const full = ['-c', 'diff.suppressBlankEmpty=false', 'diff', '--no-color', '--unified=100000000', base, '--'];
    const posts = new Map<string, string[]>();
    parts(full, 200).out.forEach(p => mergeParts(posts, parsePostimages(p)));
    expect([...posts]).toEqual([...parsePostimages(git(...full))]);
  });

  test('an output over a pipe read\'s limit still arrives whole, and the secrets check reads it through the parts', () => {
    const args = [...DIFF, base, '--'];
    const bytes = Buffer.byteLength(git(...args));
    const piped = spawnSync('git', args, { cwd: root, encoding: 'utf8', env, timeout: 60_000, maxBuffer: Math.floor(bytes / 4) });
    expect((piped.error as NodeJS.ErrnoException | undefined)?.code).toBe('ENOBUFS');
    const { r, out } = parts(args, Math.floor(bytes / 8));
    expect(r.ok).toBe(true);
    expect(Buffer.byteLength(out.join(''))).toBe(bytes);
    const ctx = { repoRoot: root, mergeBase: base, env, touched: [] } as unknown as PregateContext;
    const files = addedLines(ctx).map(p => p.file).sort();
    expect(files).toContain('results/big.log');
    expect(files).toContain('notes/fake-header.md');
    expect(files.filter(f => f.startsWith('results/run-')).length).toBe(120);
  });

  test('a git that fails is not ok, and leaves no file behind', () => {
    const before = fs.readdirSync(os.tmpdir()).filter(f => f.startsWith('gstack-diff-')).length;
    const r = gitDiffInParts(['diff', 'f'.repeat(40), '--'], { cwd: root, timeout: 60_000, env }, () => { throw new Error('no part expected'); });
    expect(r.ok).toBe(false);
    expect(fs.readdirSync(os.tmpdir()).filter(f => f.startsWith('gstack-diff-')).length).toBe(before);
  });
});

/** Run `fn` with TMPDIR pointing at a fresh private directory and return the gstack-diff-* entries left in it. */
function leftInPrivateTmp(fn: () => void): string[] {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'diff-parts-tmp-'));
  const keys = ['TMPDIR', 'TMP', 'TEMP'] as const;
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  Object.assign(process.env, { TMPDIR: tmp, TMP: tmp, TEMP: tmp });
  try {
    fn();
    return fs.readdirSync(tmp).filter(f => f.startsWith('gstack-diff-'));
  } finally {
    for (const k of keys) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

describe('gitDiffLines and gitDiffPatchId', () => {
  // Value: protects=streaming line-by-line reads decode UTF-8 and line boundaries identically to whole-diff strings across
  //   arbitrary chunk sizes without hitting a pipe maxBuffer; fails_when=a multi-byte char or line split across chunks corrupts
  //   lines or leaves temp dirs behind; seam=gitDiffLines with tiny chunkBytes on a real git repo
  test('gitDiffLines yields exact lines across small chunk boundaries including multi-byte UTF-8', () => {
    const args = ['-c', 'core.quotePath=false', ...DIFF, base, '--'];
    const whole = git(...args);
    const expected = whole.endsWith('\n') ? whole.slice(0, -1).split('\n') : whole.split('\n');
    expect(leftInPrivateTmp(() => {
      for (const chunkBytes of [1, 7, 13, 257, 4096]) {
        const got: string[] = [];
        const r = gitDiffLines(args, { cwd: root, timeout: 60_000, env }, line => got.push(line), chunkBytes);
        expect(r).toEqual({ ok: true });
        expect(got).toEqual(expected);
      }
    })).toEqual([]);
  }, 60_000);

  // Value: protects=gitDiffLines fails closed on non-zero git exit without calling onLine or leaking temp files;
  //   fails_when=an invalid ref returns ok or leaks gstack-diff-* dirs; seam=gitDiffLines
  test('gitDiffLines fails closed on git failure and cleans up its temp directory', () => {
    expect(leftInPrivateTmp(() => {
      const r = gitDiffLines(['diff', 'f'.repeat(40), '--'], { cwd: root, timeout: 60_000, env }, () => { throw new Error('no line expected'); });
      expect(r.ok).toBe(false);
    })).toEqual([]);
  });

  // Value: protects=gitDiffPatchId hashes large diffs via a private file into git patch-id --verbatim with zero JS stdout
  //   buffering; fails_when=the file-backed hash differs from piped patch-id or fails on an empty diff / bad ref; seam=gitDiffPatchId
  test('gitDiffPatchId matches piped git patch-id --verbatim, handles empty diffs, and fails closed on bad refs', () => {
    const args = ['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', base, 'HEAD'];
    const whole = git(...args);
    const piped = spawnSync('git', ['patch-id', '--verbatim'], { cwd: root, input: whole, encoding: 'utf8', env, timeout: 60_000 });
    expect(piped.status).toBe(0);
    const expectedId = piped.stdout.trim().split(/\s+/)[0]!;
    const got = gitDiffPatchId(args, { cwd: root, timeout: 60_000, env });
    expect(got).toEqual({ ok: true, patchId: expectedId });
    const empty = gitDiffPatchId(['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', 'HEAD', 'HEAD'], { cwd: root, timeout: 60_000, env });
    expect(empty).toEqual({ ok: true, patchId: '' });
    const bad = gitDiffPatchId(['diff', 'f'.repeat(40), 'HEAD'], { cwd: root, timeout: 60_000, env });
    expect(bad.ok).toBe(false);
  });
});

describe('scratch directory placement', () => {
  // Value: protects=an unwritable or missing TMPDIR falls back to a private directory under gstack's state root, never the
  //   checkout or its git dir, and is never created by the reader; fails_when=a missing TMPDIR fails the read, gets created,
  //   or the fallback leaves a gstack-diff-* directory behind; seam=gitDiffLines with TMPDIR and GSTACK_STATE_ROOT set
  test('a missing TMPDIR falls back to the state root, sweeps only stale spools there, and leaves nothing behind', () => {
    const state = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'diff-parts-state-')));
    const stale = path.join(state, 'tmp', 'gstack-diff-stale');
    const fresh = path.join(state, 'tmp', 'gstack-diff-fresh');
    for (const d of [stale, fresh]) fs.mkdirSync(d, { recursive: true });
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(stale, old, old);
    const missing = path.join(root, 'no-such-tmp');
    const keys = ['TMPDIR', 'TMP', 'TEMP', 'GSTACK_STATE_ROOT'] as const;
    const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    Object.assign(process.env, { TMPDIR: missing, TMP: missing, TEMP: missing, GSTACK_STATE_ROOT: state });
    try {
      const seen: string[] = [];
      const r = gitDiffLines([...DIFF, base, '--'], { cwd: root, timeout: 60_000, env }, () => {
        if (!seen.length) seen.push(...fs.readdirSync(path.join(state, 'tmp')).filter(d => d !== 'gstack-diff-fresh').map(d => `${d}:${(fs.statSync(path.join(state, 'tmp', d)).mode & 0o777).toString(8)}`));
      });
      expect(r).toEqual({ ok: true });
      expect(seen).toEqual([expect.stringMatching(/^gstack-diff-[^:]+:700$/)]);
      expect(fs.existsSync(missing)).toBe(false);
      expect(fs.readdirSync(path.join(state, 'tmp'))).toEqual(['gstack-diff-fresh']);
    } finally {
      for (const k of keys) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
      fs.rmSync(state, { recursive: true, force: true });
    }
  });
  // Value: protects=a read-only scan never falls back into the checkout it reads; fails_when=a relative or in-repository
  //   state root (no HOME in a container) receives the scratch directory; seam=gitDiffLines with TMPDIR missing
  test('a state root inside the checkout or relative to it is never used as the fallback', () => {
    const missing = path.join(root, 'no-such-tmp');
    const keys = ['TMPDIR', 'TMP', 'TEMP', 'GSTACK_STATE_ROOT'] as const;
    const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    try {
      for (const stateRoot of [path.join(root, '.gstack'), path.join(root, '..gstack'), '.gstack']) {
        Object.assign(process.env, { TMPDIR: missing, TMP: missing, TEMP: missing, GSTACK_STATE_ROOT: stateRoot });
        const r = gitDiffLines([...DIFF, base, '--'], { cwd: root, timeout: 60_000, env }, () => { throw new Error('no line expected'); });
        expect([stateRoot, r.ok]).toEqual([stateRoot, false]);
        expect(fs.existsSync(path.join(root, '.gstack'))).toBe(false);
        expect(fs.existsSync(path.join(root, '..gstack'))).toBe(false);
        expect(fs.existsSync(missing)).toBe(false);
      }
    } finally {
      for (const k of keys) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  });

  // Value: protects=a TMPDIR inside the checkout is skipped for the external state root, so no spool ever appears in the
  //   working tree a concurrent `git add -A` or `git ls-files --others` could see; fails_when=the spool lands under the
  //   in-checkout TMPDIR; seam=gitDiffLines with TMPDIR under root and an external GSTACK_STATE_ROOT
  test('a TMPDIR inside the checkout is skipped for the state root', () => {
    const state = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'diff-parts-state-')));
    const inside = path.join(root, 'tmp-inside');
    fs.mkdirSync(inside);
    const keys = ['TMPDIR', 'TMP', 'TEMP', 'GSTACK_STATE_ROOT'] as const;
    const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    Object.assign(process.env, { TMPDIR: inside, TMP: inside, TEMP: inside, GSTACK_STATE_ROOT: state });
    try {
      const seen: string[][] = [];
      const r = gitDiffLines([...DIFF, base, '--'], { cwd: root, timeout: 60_000, env }, () => {
        if (!seen.length) seen.push(fs.readdirSync(inside), fs.readdirSync(path.join(state, 'tmp')));
      });
      expect(r).toEqual({ ok: true });
      expect(seen).toEqual([[], [expect.stringMatching(/^gstack-diff-/)]]);
      expect(fs.readdirSync(path.join(state, 'tmp'))).toEqual([]);
    } finally {
      for (const k of keys) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
      fs.rmSync(inside, { recursive: true, force: true });
      fs.rmSync(state, { recursive: true, force: true });
    }
  });
});
