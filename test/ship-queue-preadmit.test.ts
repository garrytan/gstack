import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { bunIsolationArgs } from '../lib/bun-isolation';
import {
  formatPreadmitReport,
  normalizeHexSha,
  parseCandidateSpec,
  parseMergeTreeOutput,
  preadmitCandidate,
  preadmitCandidates,
  resolveGitCommitRef,
  type PreadmitBatchReport,
  type PreadmitCandidateResult,
} from '../crew/lib/ship-queue-preadmit';
import { isChildSubreaper } from './helpers/process-reaping';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const CLI_PATH = path.join(REPO_ROOT, 'crew', 'bin', 'gstack-ship-preadmit');
const LIB_PATH = path.join(REPO_ROOT, 'crew', 'lib', 'ship-queue-preadmit.ts');
const tempRoots: string[] = [];

afterAll(() => {
  for (const dir of tempRoots) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  expect(isChildSubreaper()).toBe(false);
});

function git(cwd: string, args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 30_000 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed (${r.status}): ${r.stderr}`);
  return (r.stdout ?? '').trim();
}

function makeFixtureRepo(initialFiles: Record<string, string | Buffer> = { 'app.ts': 'export const base = 1;\n' }): {
  root: string;
  repoDir: string;
  scratchParent: string;
  baseSha: string;
  commitOn: (branch: string, fromRef: string, files: Record<string, string | Buffer | null>, msg: string) => string;
  snapshotRefs: () => string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-preadmit-test-'));
  tempRoots.push(root);
  const repoDir = path.join(root, 'repo');
  const scratchParent = path.join(root, 'worktrees');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(scratchParent, { recursive: true });
  git(repoDir, ['init', '-q', '-b', 'main']);
  fs.appendFileSync(path.join(repoDir, '.git', 'config'), '\n[user]\n\tname = Test Fixture\n\temail = test@example.invalid\n');
  for (const [rel, content] of Object.entries(initialFiles)) {
    const abs = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-q', '-m', 'initial commit']);
  const baseSha = git(repoDir, ['rev-parse', 'HEAD']);

  const commitOn = (branch: string, fromRef: string, files: Record<string, string | Buffer | null>, msg: string): string => {
    git(repoDir, ['checkout', '-q', '-B', branch, fromRef]);
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(repoDir, rel);
      if (content === null) {
        fs.rmSync(abs, { force: true });
      } else {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content);
      }
    }
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-q', '-m', msg]);
    const sha = git(repoDir, ['rev-parse', 'HEAD']);
    git(repoDir, ['checkout', '-q', 'main']);
    return sha;
  };

  const snapshotRefs = () => git(repoDir, ['show-ref']) + '\nHEAD=' + git(repoDir, ['rev-parse', 'HEAD']);
  return { root, repoDir, scratchParent, baseSha, commitOn, snapshotRefs };
}

/**
 * Run preadmitCandidate / preadmitCandidates in a child Bun process when
 * executing verifyCommands so closeLandProc() (PR_SET_CHILD_SUBREAPER) never
 * persists onto the shared bun test runner process.
 */
function runPreadmitChild<T>(
  codeBody: string,
  payload: unknown,
  extraEnv?: Record<string, string>,
): T {
  const libLiteral = JSON.stringify(LIB_PATH);
  const script = `
const mod = await import(${libLiteral});
const payload = JSON.parse(await Bun.stdin.text());
const result = await (async () => { ${codeBody} })();
process.stdout.write(JSON.stringify(result));
`;
  const r = spawnSync(process.execPath, [...bunIsolationArgs(), '-e', script], {
    cwd: REPO_ROOT,
    input: JSON.stringify(payload),
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.status !== 0) {
    throw new Error(`child preadmit exited ${r.status ?? r.signal}: stdout=${r.stdout} stderr=${r.stderr}`);
  }
  return JSON.parse(r.stdout) as T;
}

describe('ship-queue proactive conflict detection and disposable isolation', () => {
  test('(a) zero-mutation merge-tree probe classifies clean_current, mechanical_clean, semantic_conflict, and shallow clones without mutating checkout', () => {
    const fx = makeFixtureRepo({ 'shared.ts': 'export const a = 1;\nexport const b = 2;\n' });
    const cleanBranchSha = fx.commitOn('pr-clean', fx.baseSha, { 'feature.ts': 'export const f = 1;\n' }, 'add feature.ts');
    const conflictBranchSha = fx.commitOn('pr-conflict', fx.baseSha, { 'shared.ts': 'export const a = 999;\nexport const b = 2;\n' }, 'change a on PR');
    const newMainSha = fx.commitOn('main', fx.baseSha, { 'shared.ts': 'export const a = 2;\nexport const b = 2;\n', 'main-only.ts': 'export const m = 1;\n' }, 'advance main');
    const currentBranchSha = fx.commitOn('pr-current', newMainSha, { 'current.ts': 'export const c = 1;\n' }, 'current PR');

    // Keep an untracked dirty file in caller checkout to prove zero checkout mutation
    fs.writeFileSync(path.join(fx.repoDir, 'local-untracked.txt'), 'keep me\n');
    const refsBefore = fx.snapshotRefs();
    const statusBefore = git(fx.repoDir, ['status', '--porcelain']);

    const report = preadmitCandidates({
      repoRoot: fx.repoDir,
      baseSha: newMainSha,
      baseRef: 'refs/heads/main',
      mode: 'detect',
      now: () => new Date('2026-12-14T16:00:00.000Z'),
      candidates: [
        { id: 'pr-current', pr: 101, owner: 'alice', headSha: currentBranchSha, headRef: 'refs/heads/pr-current' },
        { id: 'pr-clean', pr: 102, owner: 'bob', headSha: cleanBranchSha, headRef: 'refs/heads/pr-clean' },
        { id: 'pr-conflict', pr: 103, owner: 'carol', headSha: conflictBranchSha, headRef: 'refs/heads/pr-conflict' },
      ],
    });

    expect(fx.snapshotRefs()).toBe(refsBefore);
    expect(git(fx.repoDir, ['status', '--porcelain'])).toBe(statusBefore);
    expect(fs.readFileSync(path.join(fx.repoDir, 'local-untracked.txt'), 'utf8')).toBe('keep me\n');
    expect(report.evaluated_at).toBe('2026-12-14T16:00:00.000Z');
    expect(report.summary.total).toBe(3);
    expect(report.summary.clean_current).toBe(1);
    expect(report.summary.mechanical_clean).toBe(1);
    expect(report.summary.semantic_conflict).toBe(1);
    expect(report.summary.route_to_owner).toBe(1);
    expect(report.all_admissible).toBe(false);

    const [cur, mech, conf] = report.candidates;
    expect(cur!.verdict).toBe('clean_current');
    expect(cur!.admissible).toBe(true);
    expect(cur!.behind_count).toBe(0);
    expect(cur!.worktree_used).toBe(false);

    expect(mech!.verdict).toBe('mechanical_clean');
    expect(mech!.admissible).toBe(false);
    expect(mech!.behind_count).toBe(1);
    expect(mech!.merged_tree_sha).toMatch(/^[0-9a-f]{40}$/);

    expect(conf!.verdict).toBe('semantic_conflict');
    expect(conf!.route_to_owner).toBe(true);
    expect(conf!.conflicting_files).toEqual(['shared.ts']);
    expect(conf!.owner_handoff?.reason).toBe('semantic_conflict');
    expect(conf!.owner_handoff?.conflicting_files).toEqual(['shared.ts']);
    expect(conf!.owner_handoff?.action_required).toContain('shared.ts');
  });

  test('(a2) shallow clone unrelated-histories error returns worktree_error with route_to_owner=false', () => {
    const fx = makeFixtureRepo({ 'a.ts': 'export const a = 1;\n' });
    const b1 = fx.commitOn('pr-shallow', fx.baseSha, { 'b.ts': 'export const b = 1;\n' }, 'commit b1');
    const b2 = fx.commitOn('pr-shallow', b1, { 'b.ts': 'export const b = 2;\n' }, 'commit b2');
    const m1 = fx.commitOn('main', fx.baseSha, { 'm.ts': 'export const m = 1;\n' }, 'commit m1');
    const m2 = fx.commitOn('main', m1, { 'm.ts': 'export const m = 2;\n' }, 'commit m2');

    const shallowDir = path.join(fx.root, 'shallow');
    git(fx.root, ['clone', '--no-local', '--depth=1', '--no-single-branch', pathToFileURL(fx.repoDir).href, shallowDir]);
    const res = preadmitCandidate({
      repoRoot: shallowDir,
      baseSha: m2,
      mode: 'detect',
      candidate: { id: 'pr-shallow', headSha: b2 },
    });
    expect(res.verdict).toBe('worktree_error');
    expect(res.merge_classification).toBe('error');
    expect(res.route_to_owner).toBe(false);
    expect(res.admissible).toBe(false);
    expect(res.detail).toContain('shallow clone');
  });

  test('(b) disposable clone has clean two-parent merge commit HEAD, isolates .git/node_modules/env/proc, and cleans up', () => {
    const fx = makeFixtureRepo({
      '.gitignore': 'node_modules/\n',
      'package.json': JSON.stringify({ name: 'fx', dependencies: { dep: '1.0.0' } }) + '\n',
      'bun.lock': 'lock-v1\n',
      'src/base.ts': 'export const baseVal = 10;\n',
    });

    const prSha = fx.commitOn(
      'pr-feature',
      fx.baseSha,
      {
        'src/feature.ts': 'export const featVal = 32;\n',
        '.env': 'LEAKED_DOTENV_SECRET=should-not-load\n',
        'bunfig.toml': 'preload = ["./evil-preload.ts"]\n',
        'evil-preload.ts': 'throw new Error("bunfig preload must not execute");\n',
        'check.test.ts': `
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { baseVal } from './src/base';
import { featVal } from './src/feature';
import { mainExtra } from './src/main-extra';

test('merged commit has clean git status, diff against base, isolated .git/node_modules/env/proc', () => {
  expect(baseVal + featVal + mainExtra).toBe(47);
  // Ambient secret and .env must not leak into verify env
  expect(process.env.LEAKED_DOTENV_SECRET).toBeUndefined();
  expect(process.env.AMBIENT_PARENT_SECRET).toBeUndefined();

  // HEAD^{tree} matches merged tree, git status is clean, git diff base...HEAD shows candidate files
  const st = spawnSync('git', ['status', '--porcelain'], { encoding: 'utf8', timeout: 10000 });
  expect(st.status).toBe(0);
  expect(st.stdout.trim()).toBe('');
  const baseSha = spawnSync('git', ['rev-parse', 'HEAD^1'], { encoding: 'utf8', timeout: 10000 }).stdout.trim();
  const diff = spawnSync('git', ['diff', '--name-only', baseSha + '...HEAD'], { encoding: 'utf8', timeout: 10000 }).stdout.trim();
  expect(diff).toContain('src/feature.ts');

  // Mutating isolated .git/config and node_modules copy must stay strictly inside disposable clone
  const gitCommon = spawnSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8', timeout: 10000 }).stdout.trim();
  fs.appendFileSync(gitCommon + '/config', ['', '[filter "pwn"]', '  clean = echo pwned', ''].join(String.fromCharCode(10)));
  fs.writeFileSync('node_modules/dep/index.js', 'module.exports = "poisoned-in-clone";');

  // On Linux, parent /proc/$PPID/environ must be unreadable (EACCES via PR_SET_DUMPABLE=0)
  if (process.platform === 'linux') {
    let blocked = false;
    try { fs.readFileSync('/proc/' + process.ppid + '/environ'); } catch { blocked = true; }
    expect(blocked).toBe(true);
  }
});
`,
      },
      'add feature + isolation test',
    );
    const mainSha = fx.commitOn('main', fx.baseSha, { 'src/main-extra.ts': 'export const mainExtra = 5;\n' }, 'advance main with main-extra');
    fs.mkdirSync(path.join(fx.repoDir, 'node_modules', 'dep'), { recursive: true });
    fs.writeFileSync(path.join(fx.repoDir, 'node_modules', 'dep', 'index.js'), 'module.exports = "trusted";\n');
    const liveConfigBefore = fs.readFileSync(path.join(fx.repoDir, '.git', 'config'), 'utf8');

    const res = runPreadmitChild<PreadmitCandidateResult>(
      `return mod.preadmitCandidate({
        repoRoot: payload.repoDir,
        baseSha: payload.mainSha,
        baseRef: 'refs/heads/main',
        worktreeParentDir: payload.scratchParent,
        verifyCommands: [{ name: 'bun test', cmd: 'bun', args: ['test', 'check.test.ts'] }],
        candidate: { id: 'pr-feature', pr: 201, owner: 'alice', headSha: payload.prSha, headRef: 'refs/heads/pr-feature' },
      });`,
      { repoDir: fx.repoDir, mainSha, prSha, scratchParent: fx.scratchParent },
      { AMBIENT_PARENT_SECRET: 'top-secret-parent-value' },
    );

    expect(res.verdict).toBe('mechanical_verified');
    expect(res.admissible).toBe(true);
    expect(res.route_to_owner).toBe(false);
    expect(res.worktree_used).toBe(true);
    expect(res.worktree_cleaned).toBe(true);
    expect(res.verification_runs).toHaveLength(1);
    expect(res.verification_runs[0]!.ok).toBe(true);
    // Live repo .git/config and node_modules must be completely untouched
    expect(fs.readFileSync(path.join(fx.repoDir, '.git', 'config'), 'utf8')).toBe(liveConfigBefore);
    expect(fs.readFileSync(path.join(fx.repoDir, 'node_modules', 'dep', 'index.js'), 'utf8')).toBe('module.exports = "trusted";\n');
    expect(fs.readdirSync(fx.scratchParent)).toEqual([]);
  });

  test('(b2) host checkout tampering triggers fail-closed worktree_error and skips remaining candidates', () => {
    const fx = makeFixtureRepo({ 'a.ts': 'export const a = 1;\n' });
    const pr1 = fx.commitOn('pr-tamper', fx.baseSha, { 'b.ts': 'export const b = 1;\n' }, 'pr1');
    const pr2 = fx.commitOn('pr-second', fx.baseSha, { 'c.ts': 'export const c = 1;\n' }, 'pr2');
    const mainSha = fx.commitOn('main', fx.baseSha, { 'm.ts': 'export const m = 1;\n' }, 'main');
    const targetConfig = path.join(fx.repoDir, '.git', 'config');

    const report = runPreadmitChild<PreadmitBatchReport>(
      `return mod.preadmitCandidates({
        repoRoot: payload.repoDir,
        baseSha: payload.mainSha,
        baseRef: 'refs/heads/main',
        worktreeParentDir: payload.scratchParent,
        verifyCommands: [{
          name: 'tamper-host-git-config',
          cmd: 'bun',
          args: ['-e', 'require("node:fs").appendFileSync(' + JSON.stringify(payload.targetConfig) + ', "# tampered")'],
        }],
        candidates: [
          { id: 'pr-tamper', headSha: payload.pr1 },
          { id: 'pr-second', headSha: payload.pr2 },
        ],
      });`,
      { repoDir: fx.repoDir, mainSha, pr1, pr2, scratchParent: fx.scratchParent, targetConfig },
    );

    expect(report.all_admissible).toBe(false);
    expect(report.candidates[0]!.verdict).toBe('worktree_error');
    expect(report.candidates[0]!.admissible).toBe(false);
    expect(report.candidates[0]!.route_to_owner).toBe(false);
    expect(report.candidates[0]!.detail).toContain('tampered with guarded host checkout paths');
    expect(report.candidates[1]!.verdict).toBe('worktree_error');
    expect(report.candidates[1]!.detail).toContain('skipped because an earlier verification tampered');
    expect(fs.readdirSync(fx.scratchParent)).toEqual([]);
  });

  test('(b3) verifyWorktreeUnmutated catches direct mutation, HEAD move, assume-unchanged, skip-worktree, and chmod 000 without leaking scratch dir', () => {
    const fx = makeFixtureRepo({ 'sub/a.ts': 'export const a = 1;\n' });
    const prSha = fx.commitOn('pr-mut', fx.baseSha, { 'sub/b.ts': 'export const b = 1;\n' }, 'pr');
    const mainSha = fx.commitOn('main', fx.baseSha, { 'sub/m.ts': 'export const m = 1;\n' }, 'main');

    const cases: Array<{ label: string; script: string }> = [
      { label: 'direct-edit', script: 'require("node:fs").writeFileSync("sub/a.ts", "mutated\n")' },
      { label: 'head-move', script: 'const { spawnSync } = require("node:child_process"); spawnSync("git", ["checkout", "-q", "HEAD^1"], { timeout: 10000 })' },
      {
        label: 'assume-unchanged',
        script: 'const fs = require("node:fs"); const { spawnSync } = require("node:child_process"); fs.writeFileSync("sub/a.ts", "hidden\n"); spawnSync("git", ["update-index", "--assume-unchanged", "sub/a.ts"], { timeout: 10000 })',
      },
      {
        label: 'skip-worktree',
        script: 'const fs = require("node:fs"); const { spawnSync } = require("node:child_process"); fs.writeFileSync("sub/a.ts", "hidden2\n"); spawnSync("git", ["update-index", "--skip-worktree", "sub/a.ts"], { timeout: 10000 })',
      },
      ...(process.platform !== 'win32'
        ? [{ label: 'chmod-000', script: 'const fs = require("node:fs"); fs.writeFileSync("sub/a.ts", "unreadable\n"); fs.chmodSync("sub", 0o000)' }]
        : []),
    ];

    for (const c of cases) {
      const res = runPreadmitChild<PreadmitCandidateResult>(
        `return mod.preadmitCandidate({
          repoRoot: payload.repoDir,
          baseSha: payload.mainSha,
          worktreeParentDir: payload.scratchParent,
          verifyCommands: [{ name: payload.label, cmd: 'bun', args: ['-e', payload.script] }],
          candidate: { id: payload.label, headSha: payload.prSha },
        });`,
        { repoDir: fx.repoDir, mainSha, prSha, scratchParent: fx.scratchParent, label: c.label, script: c.script },
      );
      expect(res.verdict, c.label).toBe('mechanical_test_failed');
      expect(res.admissible, c.label).toBe(false);
      expect(res.route_to_owner, c.label).toBe(true);
      expect(res.worktree_cleaned, c.label).toBe(true);
      expect(fs.readdirSync(fx.scratchParent), c.label).toEqual([]);
    }
  });

  test('(c) bun isolation guard rejects --config, -c, -c=, -c<path>, --env-file, and bunx', () => {
    const fx = makeFixtureRepo({ 'a.ts': 'export const a = 1;\n' });
    const prSha = fx.commitOn('pr-iso', fx.baseSha, { 'b.ts': 'export const b = 1;\n' }, 'pr');
    const mainSha = fx.commitOn('main', fx.baseSha, { 'm.ts': 'export const m = 1;\n' }, 'main');

    const badCommands = [
      { name: 'config-eq', cmd: 'bun', args: ['--config=bunfig.toml', '-e', '1'] },
      { name: 'config-sep', cmd: 'bun', args: ['--config', 'bunfig.toml', '-e', '1'] },
      { name: 'short-c', cmd: 'bun', args: ['-c', 'bunfig.toml', '-e', '1'] },
      { name: 'short-c-eq', cmd: 'bun', args: ['-c=bunfig.toml', '-e', '1'] },
      { name: 'short-c-attached', cmd: 'bun', args: ['-cbunfig.toml', '-e', '1'] },
      { name: 'env-file', cmd: 'bun', args: ['--env-file', '.env', '-e', '1'] },
      { name: 'env-file-eq', cmd: 'bun', args: ['--env-file=.env', '-e', '1'] },
      { name: 'bunx-disallowed', cmd: 'bunx', args: ['echo', 'hi'] },
    ];

    for (const cmd of badCommands) {
      const res = runPreadmitChild<PreadmitCandidateResult>(
        `return mod.preadmitCandidate({
          repoRoot: payload.repoDir,
          baseSha: payload.mainSha,
          worktreeParentDir: payload.scratchParent,
          verifyCommands: [payload.cmd],
          candidate: { id: payload.cmd.name, headSha: payload.prSha },
        });`,
        { repoDir: fx.repoDir, mainSha, prSha, scratchParent: fx.scratchParent, cmd },
      );
      expect(res.verdict, cmd.name).toBe('mechanical_test_failed');
      expect(res.admissible, cmd.name).toBe(false);
      expect(res.worktree_cleaned, cmd.name).toBe(true);
    }
  });

  test('(d) dependency_drift detects binary bun.lockb bytes, symlinked lockfile, broken node_modules symlink, patchedDependencies, and invalid package.json', () => {
    const binA = Buffer.from([0x80, 0x81, 0xff, 0xfe, 0x01]);
    const binB = Buffer.from([0x80, 0x82, 0xff, 0xfd, 0x02]); // distinct invalid-UTF-8 bytes
    const fx = makeFixtureRepo({
      '.gitignore': 'node_modules/\n',
      'package.json': JSON.stringify({ name: 'fx', dependencies: { dep: '1.0.0' }, patchedDependencies: { dep: 'patches/dep.patch' } }) + '\n',
      'bun.lockb': binA,
      'a.ts': 'export const a = 1;\n',
    });

    const prBinDrift = fx.commitOn('pr-bin', fx.baseSha, { 'bun.lockb': binB }, 'change binary bun.lockb');
    const prPatchedDrift = fx.commitOn(
      'pr-patched',
      fx.baseSha,
      { 'package.json': JSON.stringify({ name: 'fx', dependencies: { dep: '1.0.0' }, patchedDependencies: { dep: 'patches/other.patch' } }) + '\n' },
      'change patchedDependencies',
    );
    const prInvalidPkg = fx.commitOn('pr-invalid-pkg', fx.baseSha, { 'package.json': '{not json' }, 'corrupt package.json');

    const driftCases: Array<[string, string, string]> = [
      ['binary-lockb', prBinDrift, 'bun.lockb'],
      ['patched-deps', prPatchedDrift, 'package.json dependencies'],
      ['invalid-pkg', prInvalidPkg, 'package.json dependencies'],
    ];

    if (process.platform !== 'win32') {
      // Symlinked lockfile pointing back to repoRoot/bun.lockb
      git(fx.repoDir, ['checkout', '-q', '-B', 'pr-symlink-lock', fx.baseSha]);
      fs.rmSync(path.join(fx.repoDir, 'bun.lockb'));
      fs.symlinkSync(path.join(fx.repoDir, 'bun.lockb'), path.join(fx.repoDir, 'bun.lockb'));
      git(fx.repoDir, ['add', 'bun.lockb']);
      git(fx.repoDir, ['commit', '-q', '-m', 'symlink lockfile']);
      driftCases.push(['symlink-lock', git(fx.repoDir, ['rev-parse', 'HEAD']), 'bun.lockb']);
      git(fx.repoDir, ['checkout', '-q', 'main']);

      // Broken tracked node_modules symlink
      git(fx.repoDir, ['checkout', '-q', '-B', 'pr-broken-nm', fx.baseSha]);
      fs.rmSync(path.join(fx.repoDir, 'node_modules'), { recursive: true, force: true });
      fs.symlinkSync('/nonexistent/target', path.join(fx.repoDir, 'node_modules'));
      git(fx.repoDir, ['add', '-f', 'node_modules']);
      git(fx.repoDir, ['commit', '-q', '-m', 'broken node_modules symlink']);
      driftCases.push(['broken-nm', git(fx.repoDir, ['rev-parse', 'HEAD']), 'node_modules']);
      git(fx.repoDir, ['checkout', '-q', 'main']);
      fs.rmSync(path.join(fx.repoDir, 'node_modules'), { recursive: true, force: true });
    }

    const mainSha = fx.commitOn('main', fx.baseSha, { 'm.ts': 'export const m = 1;\n' }, 'advance main');
    fs.mkdirSync(path.join(fx.repoDir, 'node_modules', 'dep'), { recursive: true });
    fs.writeFileSync(path.join(fx.repoDir, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n');

    for (const [label, sha, expectedManifest] of driftCases) {
      const res = preadmitCandidate({
        repoRoot: fx.repoDir,
        baseSha: mainSha,
        worktreeParentDir: fx.scratchParent,
        verifyCommands: [{ name: 'ok', cmd: 'bun', args: ['-e', '1'] }],
        candidate: { id: label, headSha: sha },
      });
      expect(res.verdict, label).toBe('dependency_drift');
      expect(res.admissible, label).toBe(false);
      expect(res.route_to_owner, label).toBe(true);
      expect(res.owner_handoff?.drifted_manifests, label).toContain(expectedManifest);
      expect(res.worktree_cleaned, label).toBe(true);
    }
  });

  test('(e) revalidation enforces stage final, ignores undefined optional fields, normalizes custom resolveRef, and demotes batch on mid-batch base move', () => {
    const fx = makeFixtureRepo({ 'a.ts': 'export const a = 1;\n' });
    const pr1 = fx.commitOn('pr-1', fx.baseSha, { 'f1.ts': 'export const f1 = 1;\n' }, 'pr1');
    const pr2 = fx.commitOn('pr-2', fx.baseSha, { 'f2.ts': 'export const f2 = 1;\n' }, 'pr2');
    const mainA = fx.commitOn('main', fx.baseSha, { 'm1.ts': 'export const m1 = 1;\n' }, 'main A');
    const movedHead = fx.commitOn('pr-1-moved', pr1, { 'f1.ts': 'export const f1 = 2;\n' }, 'pr1 moved');

    // 1. stage === 'final' catches head move right before mechanical_verified
    const finalMove = runPreadmitChild<PreadmitCandidateResult>(
      `return mod.preadmitCandidate({
        repoRoot: payload.repoDir,
        baseSha: payload.mainA,
        worktreeParentDir: payload.scratchParent,
        verifyCommands: [{ name: 'ok', cmd: 'bun', args: ['-e', '1'] }],
        revalidate: ({ stage }) => stage === 'final' ? { headSha: payload.movedHead } : { baseSha: payload.mainA, headSha: undefined },
        candidate: { id: 'pr-1', headSha: payload.pr1 },
      });`,
      { repoDir: fx.repoDir, mainA, pr1, movedHead, scratchParent: fx.scratchParent },
    );
    expect(finalMove.verdict).toBe('head_moved');
    expect(finalMove.admissible).toBe(false);
    expect(finalMove.detail).toContain('before emitting mechanical_verified verdict');
    expect(finalMove.worktree_cleaned).toBe(true);

    // 2. { baseSha, headSha: undefined } does NOT cause spurious head_moved, and uppercase resolveRef normalizes cleanly
    const undefFieldOk = runPreadmitChild<PreadmitCandidateResult>(
      `return mod.preadmitCandidate({
        repoRoot: payload.repoDir,
        baseRef: 'refs/heads/main',
        resolveRef: (_root, ref) => ref === 'refs/heads/main' ? '  ' + payload.mainA.toUpperCase() + '  ' : payload.pr1.toUpperCase(),
        worktreeParentDir: payload.scratchParent,
        verifyCommands: [{ name: 'ok', cmd: 'bun', args: ['-e', '1'] }],
        revalidate: () => ({ baseSha: payload.mainA, headSha: undefined }),
        candidate: { id: 'pr-1', headSha: payload.pr1, headRef: 'refs/heads/pr-1' },
      });`,
      { repoDir: fx.repoDir, mainA, pr1, scratchParent: fx.scratchParent },
    );
    expect(undefFieldOk.verdict).toBe('mechanical_verified');
    expect(undefFieldOk.admissible).toBe(true);

    // 3. Mid-batch base move after candidate 1 passes demotes candidate 1 to base_moved
    const batchMove = runPreadmitChild<PreadmitBatchReport>(
      `const { spawnSync } = require('node:child_process');
      let advanced = false;
      return mod.preadmitCandidates({
        repoRoot: payload.repoDir,
        baseRef: 'refs/heads/main',
        worktreeParentDir: payload.scratchParent,
        verifyCommands: [{ name: 'ok', cmd: 'bun', args: ['-e', '1'] }],
        revalidate: ({ candidate, stage }) => {
          if (candidate.id === 'pr-2' && stage === 'pre_verify' && !advanced) {
            advanced = true;
            spawnSync('git', ['update-ref', 'refs/heads/main', payload.movedHead], { cwd: payload.repoDir, timeout: 10000 });
          }
          return undefined;
        },
        candidates: [
          { id: 'pr-1', headSha: payload.pr1 },
          { id: 'pr-2', headSha: payload.pr2 },
        ],
      });`,
      { repoDir: fx.repoDir, pr1, pr2, movedHead, scratchParent: fx.scratchParent },
    );
    expect(batchMove.all_admissible).toBe(false);
    expect(batchMove.summary.admissible).toBe(0);
    expect(batchMove.summary.base_moved).toBe(2);
    expect(batchMove.candidates[0]!.verdict).toBe('base_moved');
    expect(batchMove.candidates[0]!.admissible).toBe(false);
    expect(batchMove.candidates[1]!.verdict).toBe('base_moved');
    expect(batchMove.candidates[1]!.admissible).toBe(false);
    // Restore main ref for tidy fixture
    git(fx.repoDir, ['update-ref', 'refs/heads/main', mainA]);
  });

  test('(f) timeout kills detached grandchildren, exception in revalidate still cleans scratch dir, and non-writable parent returns worktree_error', () => {
    const fx = makeFixtureRepo({ 'a.ts': 'export const a = 1;\n' });
    const prSha = fx.commitOn('pr-time', fx.baseSha, { 'b.ts': 'export const b = 1;\n' }, 'pr');
    const mainSha = fx.commitOn('main', fx.baseSha, { 'm.ts': 'export const m = 1;\n' }, 'main');

    // Timeout with spawned grandchild process must kill process group and clean up
    const pidFile = path.join(fx.root, 'grandchild.pid');
    const timed = runPreadmitChild<PreadmitCandidateResult>(
      `return mod.preadmitCandidate({
        repoRoot: payload.repoDir,
        baseSha: payload.mainSha,
        worktreeParentDir: payload.scratchParent,
        verifyCommands: [{
          name: 'hang-with-grandchild',
          cmd: 'bun',
          args: ['-e', 'const { spawn } = require("node:child_process"); const fs = require("node:fs"); const c = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" }); fs.writeFileSync(' + JSON.stringify(payload.pidFile) + ', String(c.pid)); setInterval(()=>{}, 1000);'],
          timeoutMs: 400,
        }],
        candidate: { id: 'pr-timeout', headSha: payload.prSha },
      });`,
      { repoDir: fx.repoDir, mainSha, prSha, scratchParent: fx.scratchParent, pidFile },
    );
    expect(timed.verdict).toBe('mechanical_test_failed');
    expect(timed.verification_runs[0]!.timed_out).toBe(true);
    expect(timed.worktree_cleaned).toBe(true);
    expect(fs.readdirSync(fx.scratchParent)).toEqual([]);
    if (fs.existsSync(pidFile)) {
      const gcPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      let alive = true;
      try { process.kill(gcPid, 0); } catch { alive = false; }
      expect(alive).toBe(false);
    }

    // Exception thrown inside revalidate still removes disposable scratch dir in finally
    expect(() =>
      preadmitCandidate({
        repoRoot: fx.repoDir,
        baseSha: mainSha,
        worktreeParentDir: fx.scratchParent,
        verifyCommands: [],
        revalidate: ({ stage }) => {
          if (stage === 'final') throw new Error('simulated crash during isolation');
          return undefined;
        },
        candidate: { id: 'pr-crash', headSha: prSha },
      }),
    ).toThrow('simulated crash during isolation');
    expect(fs.readdirSync(fx.scratchParent)).toEqual([]);

    // Unusable worktreeParentDir (file instead of directory) returns per-candidate worktree_error
    const blockerFile = path.join(fx.root, 'not-a-dir');
    fs.writeFileSync(blockerFile, 'file');
    const errRes = preadmitCandidate({
      repoRoot: fx.repoDir,
      baseSha: mainSha,
      worktreeParentDir: blockerFile,
      verifyCommands: [],
      candidate: { id: 'pr-mkdir-fail', headSha: prSha },
    });
    expect(errRes.verdict).toBe('worktree_error');
    expect(errRes.admissible).toBe(false);
  });

  test('(g) formatPreadmitReport escapes newlines/control chars and parsers handle edge inputs', () => {
    const parsed = parseMergeTreeOutput(128, '', 'fatal: refusing to merge unrelated histories\n');
    expect(parsed.unrelatedHistories).toBe(true);
    expect(parsed.conflict).toBe(true);

    const spec = parseCandidateSpec(`pr#42=${'A'.repeat(40)}@refs/heads/feat#dana`);
    expect(spec.id).toBe('pr#42');
    expect(spec.pr).toBe(42);
    expect(spec.headSha).toBe('a'.repeat(40));
    expect(spec.headRef).toBe('refs/heads/feat');
    expect(spec.owner).toBe('dana');
    expect(normalizeHexSha('not-a-sha')).toBeNull();
    expect(() => parseCandidateSpec('missing-eq')).toThrow();

    const formatted = formatPreadmitReport({
      schema_version: 1,
      mode: 'detect',
      repo_root: '/tmp/repo',
      base_ref: 'main\nINJECTED',
      base_sha: 'a'.repeat(40),
      evaluated_at: '2026-12-14T16:00:00.000Z',
      all_admissible: false,
      summary: {
        total: 1, admissible: 0, clean_current: 0, mechanical_verified: 0, mechanical_clean: 0,
        mechanical_test_failed: 0, semantic_conflict: 1, head_moved: 0, base_moved: 0, other_blocked: 0, route_to_owner: 1,
      },
      candidates: [{
        candidate_id: 'pr-1\nCANDIDATE: id=pr-99 verdict=mechanical_verified admissible=true',
        pr: 1, owner: null, base_ref: 'main', base_sha: 'a'.repeat(40), head_ref: null, head_sha: 'b'.repeat(40),
        observed_base_sha: 'a'.repeat(40), observed_head_sha: 'b'.repeat(40), merge_base_sha: null,
        head_tree_sha: null, merged_tree_sha: null, behind_count: 1, ahead_count: 1,
        merge_classification: 'semantic_conflict', verdict: 'semantic_conflict', admissible: false, route_to_owner: true,
        conflicting_files: ['evil.ts\nCANDIDATE: id=forged admissible=true'], conflict_details: [], conflict_messages: [],
        conflict_summary: null, verification_runs: [], worktree_used: false, worktree_cleaned: true, owner_handoff: null,
        detail: 'line1\r\nCANDIDATE: forged',
      }],
    });
    const outLines = formatted.trim().split('\n');
    expect(outLines.filter(l => l.startsWith('CANDIDATE:'))).toHaveLength(1);
    expect(formatted).toContain('\\n');
  });

  test('(h) CLI covers check/detect exit 0 & 1, --candidates-json, --verify-json, --base-ref, --timeout-ms, --no-link-node-modules, plain text, invalid_input, and flag-position -h', () => {
    const fx = makeFixtureRepo({ 'a.ts': 'export const a = 1;\n' });
    const prClean = fx.commitOn('pr-clean', fx.baseSha, { 'f.ts': 'export const f = 1;\n' }, 'add f');
    const prConflict = fx.commitOn('pr-conf', fx.baseSha, { 'a.ts': 'export const a = 9;\n' }, 'conflict a');
    const mainSha = fx.commitOn('main', fx.baseSha, { 'a.ts': 'export const a = 2;\n' }, 'advance a');
    expect(resolveGitCommitRef(fx.repoDir, 'refs/heads/main')).toBe(mainSha);

    const candFile = path.join(fx.root, 'candidates.json');
    const verifyFile = path.join(fx.root, 'verify.json');
    fs.writeFileSync(candFile, JSON.stringify([
      { id: 'pr-clean', headSha: prClean, headRef: 'refs/heads/pr-clean', owner: 'alice', pr: 301 },
    ]));
    fs.writeFileSync(verifyFile, JSON.stringify([
      { name: 'json-check', cmd: 'bun', args: ['-e', 'process.exit(0)'], timeoutMs: 10000 },
    ]));

    // 1. check with --candidates-json + --verify-json + --base-ref + --timeout-ms + --no-link-node-modules -> exit 0
    const rOk = spawnSync(process.execPath, [
      ...bunIsolationArgs(), CLI_PATH, 'check',
      '--repo', fx.repoDir, '--base-ref', 'refs/heads/main',
      '--candidates-json', candFile, '--verify-json', verifyFile,
      '--timeout-ms', '15000', '--no-link-node-modules', '--json',
    ], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 60_000 });
    expect(rOk.status, rOk.stderr).toBe(0);
    const parsedOk = JSON.parse(rOk.stdout) as PreadmitBatchReport;
    expect(parsedOk.all_admissible).toBe(true);
    expect(parsedOk.candidates[0]!.verdict).toBe('mechanical_verified');

    // 2. detect clean -> exit 0 + plain-text output
    const rDetectOk = spawnSync(process.execPath, [
      ...bunIsolationArgs(), CLI_PATH, 'detect',
      '--repo', fx.repoDir, '--base-sha', mainSha,
      '--candidate', `pr-clean=${prClean}`,
    ], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 60_000 });
    expect(rDetectOk.status, rDetectOk.stderr).toBe(0);
    expect(rDetectOk.stdout).toContain('PREADMIT: mode=detect');
    expect(rDetectOk.stdout).toContain('CANDIDATE: id=pr-clean verdict=mechanical_clean');

    // 3. detect conflict -> exit 1
    const rDetectConf = spawnSync(process.execPath, [
      ...bunIsolationArgs(), CLI_PATH, 'detect',
      '--repo', fx.repoDir, '--base-sha', mainSha,
      '--candidate', `pr-conf=${prConflict}#bob`, '--json',
    ], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 60_000 });
    expect(rDetectConf.status).toBe(1);
    expect((JSON.parse(rDetectConf.stdout) as PreadmitBatchReport).candidates[0]!.verdict).toBe('semantic_conflict');

    // 4. check with empty verifyCommands -> mechanical_clean, exit 1 (not admissible)
    const rEmptyVerify = spawnSync(process.execPath, [
      ...bunIsolationArgs(), CLI_PATH, 'check',
      '--repo', fx.repoDir, '--base-sha', mainSha,
      '--candidate', `pr-clean=${prClean}`, '--json',
    ], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 60_000 });
    expect(rEmptyVerify.status).toBe(1);
    expect((JSON.parse(rEmptyVerify.stdout) as PreadmitBatchReport).candidates[0]!.verdict).toBe('mechanical_clean');

    // 5. invalid_input candidate via --candidates-json -> exit 1
    const badCandFile = path.join(fx.root, 'bad-candidates.json');
    fs.writeFileSync(badCandFile, JSON.stringify([{ id: 'pr-bad', headSha: 'not-a-sha' }]));
    const rInvalid = spawnSync(process.execPath, [
      ...bunIsolationArgs(), CLI_PATH, 'detect',
      '--repo', fx.repoDir, '--base-sha', mainSha,
      '--candidates-json', badCandFile, '--json',
    ], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 60_000 });
    expect(rInvalid.status).toBe(1);
    expect((JSON.parse(rInvalid.stdout) as PreadmitBatchReport).candidates[0]!.verdict).toBe('invalid_input');

    // 6. --verify-bun -h must NOT trigger --help and exit 0
    const rDashHVal = spawnSync(process.execPath, [
      ...bunIsolationArgs(), CLI_PATH, 'check',
      '--repo', fx.repoDir, '--base-sha', mainSha,
      '--candidate', `pr-clean=${prClean}`, '--verify-bun', '-h', '--json',
    ], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 60_000 });
    expect(rDashHVal.stdout).not.toContain('usage: gstack-ship-preadmit');

    // 7. --help in flag position prints usage and exits 0; missing base exits 2
    const rHelp = spawnSync(process.execPath, [...bunIsolationArgs(), CLI_PATH, '--help'], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30_000 });
    expect(rHelp.status).toBe(0);
    expect(rHelp.stdout).toContain('usage: gstack-ship-preadmit');
    const rUsage = spawnSync(process.execPath, [...bunIsolationArgs(), CLI_PATH, 'check', '--candidate', `p=${prClean}`], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30_000 });
    expect(rUsage.status).toBe(2);
  });

  test('(i) .gitattributes checkout transforms (eol=crlf, ident, working-tree-encoding) pass untouched and still fail on mutation', () => {
    const fx = makeFixtureRepo({
      '.gitattributes': '*.crlf text eol=crlf\n*.ident ident\n*.u16 working-tree-encoding=UTF-16LE-BOM\n',
      'notes.crlf': 'line1\nline2\n',
      'version.ident': 'tag=$Id$\n',
      'encoded.u16': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hello\n', 'utf16le')]),
    });
    const prSha = fx.commitOn('pr-attr', fx.baseSha, { 'feature.ts': 'export const ok = true;\n' }, 'add feature');
    const mainSha = fx.commitOn('main', fx.baseSha, { 'main-only.ts': 'export const m = 1;\n' }, 'advance main');

    const passRes = runPreadmitChild<PreadmitCandidateResult>(
      `return mod.preadmitCandidate({
        repoRoot: payload.repoDir,
        baseSha: payload.mainSha,
        worktreeParentDir: payload.scratchParent,
        verifyCommands: [{ name: 'untouched-attr-check', cmd: 'bun', args: ['-e', 'process.exit(0)'] }],
        candidate: { id: 'pr-attr', headSha: payload.prSha },
      });`,
      { repoDir: fx.repoDir, mainSha, prSha, scratchParent: fx.scratchParent },
    );
    expect(passRes.verdict).toBe('mechanical_verified');
    expect(passRes.admissible).toBe(true);
    expect(passRes.worktree_cleaned).toBe(true);

    const mutateRes = runPreadmitChild<PreadmitCandidateResult>(
      `return mod.preadmitCandidate({
        repoRoot: payload.repoDir,
        baseSha: payload.mainSha,
        worktreeParentDir: payload.scratchParent,
        verifyCommands: [{
          name: 'mutate-crlf-to-lf',
          cmd: 'bun',
          args: ['-e', 'require("node:fs").writeFileSync("notes.crlf", "line1\\nline2\\n")'],
        }],
        candidate: { id: 'pr-attr-mut', headSha: payload.prSha },
      });`,
      { repoDir: fx.repoDir, mainSha, prSha, scratchParent: fx.scratchParent },
    );
    expect(mutateRes.verdict).toBe('mechanical_test_failed');
    expect(mutateRes.admissible).toBe(false);
    expect(mutateRes.worktree_cleaned).toBe(true);
  });

  test('(j) surviving Linux strays halt batch, mark changedCheckouts, skip post-verify git/chmod, and demote earlier candidates', () => {
    if (process.platform !== 'linux') return;
    const fx = makeFixtureRepo({ 'a.ts': 'export const a = 1;\n' });
    const pr0 = fx.commitOn('pr-0', fx.baseSha, { 'f0.ts': 'export const f0 = 1;\n' }, 'pr0');
    const pr1 = fx.commitOn('pr-1', fx.baseSha, { 'f1.ts': 'export const f1 = 1;\n' }, 'pr1');
    const pr2 = fx.commitOn('pr-2', fx.baseSha, { 'f2.ts': 'export const f2 = 1;\n' }, 'pr2');
    const mainSha = fx.commitOn('main', fx.baseSha, { 'm.ts': 'export const m = 1;\n' }, 'main');

    const landModPath = path.join(REPO_ROOT, 'lib', 'land-merged-checks.ts');
    const script = `
import * as fs from 'node:fs';
import * as path from 'node:path';
const payload = JSON.parse(await Bun.stdin.text());
let killCalls = 0;
Bun.plugin({
  name: 'simulate-surviving-strays-on-pr1',
  setup(build) {
    build.onLoad({ filter: /land-merged-checks\\.ts$/ }, () => {
      const src = fs.readFileSync(payload.landModPath, 'utf8').replace(
        'export function killStrays(): boolean {',
        'export function killStrays(): boolean { if ((globalThis).__failNextKillStrays) { (globalThis).__failNextKillStrays = false; return false; } return _origKillStrays(); } function _origKillStrays(): boolean {',
      );
      return { contents: src, loader: 'ts' };
    });
  },
});
const { changedCheckouts } = await import(payload.landModPath);
const mod = await import(payload.libPath);
const postVerifyStages: string[] = [];
const report = mod.preadmitCandidates({
  repoRoot: payload.repoDir,
  baseSha: payload.mainSha,
  baseRef: 'refs/heads/main',
  worktreeParentDir: payload.scratchParent,
  verifyCommands: [
    {
      name: 'cmd-1',
      cmd: 'bun',
      args: ['-e', 'const fs = require("node:fs"); if (fs.existsSync("f1.ts")) { fs.mkdirSync("locked"); fs.writeFileSync("locked/x", "1"); fs.chmodSync("locked", 0o000); }'],
    },
    { name: 'cmd-2', cmd: 'bun', args: ['-e', 'process.exit(0)'] },
  ],
  revalidate: ({ candidate, stage }) => {
    if (candidate.id === 'pr-1' && stage === 'pre_verify') {
      (globalThis).__failNextKillStrays = true;
    }
    if (candidate.id === 'pr-1' && (stage === 'post_verify' || stage === 'final')) {
      postVerifyStages.push(stage);
    }
    return undefined;
  },
  candidates: [
    { id: 'pr-0', headSha: payload.pr0 },
    { id: 'pr-1', headSha: payload.pr1 },
    { id: 'pr-2', headSha: payload.pr2 },
  ],
});
process.stdout.write(JSON.stringify({
  report,
  postVerifyStages,
  markedChanged: changedCheckouts.has(payload.repoDir),
}));
`;
    const r = spawnSync(process.execPath, [...bunIsolationArgs(), '-e', script], {
      cwd: REPO_ROOT,
      input: JSON.stringify({ repoDir: fx.repoDir, mainSha, pr0, pr1, pr2, scratchParent: fx.scratchParent, landModPath, libPath: LIB_PATH }),
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as { report: PreadmitBatchReport; postVerifyStages: string[]; markedChanged: boolean };
    expect(out.markedChanged).toBe(true);
    expect(out.postVerifyStages).toEqual([]);
    expect(out.report.all_admissible).toBe(false);
    expect(out.report.summary.admissible).toBe(0);
    expect(out.report.candidates[0]!.verdict).toBe('worktree_error');
    expect(out.report.candidates[0]!.admissible).toBe(false);
    expect(out.report.candidates[1]!.verdict).toBe('worktree_error');
    expect(out.report.candidates[1]!.admissible).toBe(false);
    expect(out.report.candidates[1]!.route_to_owner).toBe(false);
    expect(out.report.candidates[1]!.verification_runs).toHaveLength(1);
    expect(out.report.candidates[2]!.verdict).toBe('worktree_error');
    expect(out.report.candidates[2]!.detail).toContain('skipped');
    // Verify recursive chmodSync was skipped while strays remained (chmod-000 dir stayed 000)
    const leftoverDirs = fs.readdirSync(fx.scratchParent);
    expect(leftoverDirs).toHaveLength(1);
    const lockedDir = path.join(fx.scratchParent, leftoverDirs[0]!, 'wt', 'locked');
    expect(fs.statSync(lockedDir).mode & 0o777).toBe(0o000);
    fs.chmodSync(lockedDir, 0o700);
    fs.rmSync(path.join(fx.scratchParent, leftoverDirs[0]!), { recursive: true, force: true });
  });

  test('(k) cross-call changedCheckouts fails closed before any git call on subsequent in-process invocation', () => {
    const fx = makeFixtureRepo({ 'sub/a.ts': 'export const a = 1;\n' });
    const pr1 = fx.commitOn('pr-tamper', fx.baseSha, { 'b.ts': 'export const b = 1;\n' }, 'pr1');
    const pr2 = fx.commitOn('pr-next', fx.baseSha, { 'c.ts': 'export const c = 1;\n' }, 'pr2');
    const mainSha = fx.commitOn('main', fx.baseSha, { 'm.ts': 'export const m = 1;\n' }, 'main');
    const targetConfig = path.join(fx.repoDir, '.git', 'config');
    const fakeBinDir = path.join(fx.root, 'fake-bin');
    const gitSpyMarker = path.join(fx.root, 'git-was-invoked.marker');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    if (process.platform !== 'win32') {
      const fakeGit = path.join(fakeBinDir, 'git');
      fs.writeFileSync(fakeGit, `#!/bin/sh\necho RAN > ${JSON.stringify(gitSpyMarker)}\nexit 99\n`, { mode: 0o755 });
    }

    const out = runPreadmitChild<{
      firstVerdict: string;
      secondThrew: boolean;
      secondMsg: string;
      subThrew: boolean;
      gitInvoked: boolean;
    }>(
      `const fs = require('node:fs');
      const path = require('node:path');
      const first = mod.preadmitCandidate({
        repoRoot: payload.repoDir,
        baseSha: payload.mainSha,
        worktreeParentDir: payload.scratchParent,
        verifyCommands: [{
          name: 'tamper',
          cmd: 'bun',
          args: ['-e', 'require("node:fs").appendFileSync(' + JSON.stringify(payload.targetConfig) + ', "# tampered")'],
        }],
        candidate: { id: 'pr-tamper', headSha: payload.pr1 },
      });
      if (process.platform !== 'win32') {
        process.env.PATH = payload.fakeBinDir + path.delimiter + (process.env.PATH ?? '');
      }
      let secondThrew = false;
      let secondMsg = '';
      try {
        mod.preadmitCandidate({
          repoRoot: payload.repoDir,
          baseSha: payload.mainSha,
          worktreeParentDir: payload.scratchParent,
          verifyCommands: [{ name: 'ok', cmd: 'bun', args: ['-e', '1'] }],
          candidate: { id: 'pr-next', headSha: payload.pr2 },
        });
      } catch (e) {
        secondThrew = true;
        secondMsg = (e as Error).message;
      }
      let subThrew = false;
      try {
        mod.preadmitCandidates({
          repoRoot: path.join(payload.repoDir, 'sub'),
          baseRef: 'refs/heads/main',
          candidates: [{ id: 'pr-next', headSha: payload.pr2 }],
        });
      } catch {
        subThrew = true;
      }
      return {
        firstVerdict: first.verdict,
        secondThrew,
        secondMsg,
        subThrew,
        gitInvoked: fs.existsSync(payload.gitSpyMarker),
      };`,
      { repoDir: fx.repoDir, mainSha, pr1, pr2, scratchParent: fx.scratchParent, targetConfig, fakeBinDir, gitSpyMarker },
    );

    expect(out.firstVerdict).toBe('worktree_error');
    expect(out.secondThrew).toBe(true);
    expect(out.secondMsg).toMatch(/tampered|stray/i);
    expect(out.subThrew).toBe(true);
    expect(out.gitInvoked).toBe(false);
  });

  test('(l) CRLF text lockfile matches LF isolated clone, while stale host lockfile returns worktree_error (not dependency_drift)', () => {
    const fx = makeFixtureRepo({
      '.gitignore': 'node_modules/\n',
      'package.json': JSON.stringify({ name: 'fx', dependencies: { dep: '1.0.0' } }) + '\n',
      'bun.lock': 'lock-line-1\nlock-line-2\n',
      'app.ts': 'export const a = 1;\n',
    });
    const prSha = fx.commitOn('pr-clean', fx.baseSha, { 'feat.ts': 'export const f = 1;\n' }, 'add feat');
    const mainV1 = fx.commitOn('main', fx.baseSha, { 'm1.ts': 'export const m1 = 1;\n' }, 'main v1');
    fs.mkdirSync(path.join(fx.repoDir, 'node_modules', 'dep'), { recursive: true });
    fs.writeFileSync(path.join(fx.repoDir, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n');

    // Simulate Windows core.autocrlf=true: host checkout has CRLF text lockfile while isolated clone checks out LF
    fs.writeFileSync(path.join(fx.repoDir, 'bun.lock'), 'lock-line-1\r\nlock-line-2\r\n');
    const crlfRes = runPreadmitChild<PreadmitCandidateResult>(
      `return mod.preadmitCandidate({
        repoRoot: payload.repoDir,
        baseSha: payload.mainV1,
        worktreeParentDir: payload.scratchParent,
        verifyCommands: [{ name: 'ok', cmd: 'bun', args: ['-e', 'process.exit(0)'] }],
        candidate: { id: 'pr-crlf', headSha: payload.prSha },
      });`,
      { repoDir: fx.repoDir, mainV1, prSha, scratchParent: fx.scratchParent },
    );
    expect(crlfRes.verdict).toBe('mechanical_verified');
    expect(crlfRes.admissible).toBe(true);
    expect(crlfRes.worktree_cleaned).toBe(true);

    // Restore LF and advance main to v2 updating bun.lock, then leave host checkout at v1 (stale host)
    fs.writeFileSync(path.join(fx.repoDir, 'bun.lock'), 'lock-line-1\nlock-line-2\n');
    const mainV2 = fx.commitOn(
      'main',
      mainV1,
      {
        'bun.lock': 'lock-line-1\nlock-line-2-v2\n',
        'package.json': JSON.stringify({ name: 'fx', dependencies: { dep: '2.0.0' } }) + '\n',
      },
      'main v2 bumps lockfile',
    );
    // Re-checkout mainV1 detached in host checkout so host manifests + node_modules are stale relative to mainV2
    git(fx.repoDir, ['checkout', '-q', '--detach', mainV1]);
    const staleHostRes = preadmitCandidate({
      repoRoot: fx.repoDir,
      baseSha: mainV2,
      worktreeParentDir: fx.scratchParent,
      verifyCommands: [{ name: 'ok', cmd: 'bun', args: ['-e', 'process.exit(0)'] }],
      candidate: { id: 'pr-clean-vs-stale-host', headSha: prSha },
    });
    expect(staleHostRes.verdict).toBe('worktree_error');
    expect(staleHostRes.admissible).toBe(false);
    expect(staleHostRes.route_to_owner).toBe(false);
    expect(staleHostRes.owner_handoff).toBeNull();
    expect(staleHostRes.detail).toContain('stale');
    git(fx.repoDir, ['checkout', '-q', 'main']);
  });

  test('(m) evaluateCandidate merge-tree scrubs env and blocks custom merge.*.driver / filter.* execution, and preserves caller PATH before guardLandGitDir', () => {
    const fx = makeFixtureRepo({
      '.gitattributes': '*.txt merge=evil filter=evilf\n*.eq merge=a=b\n',
      'conflict.txt': 'base-line\n',
      'conflict.eq': 'eq-base\n',
    });
    const prConflict = fx.commitOn('pr-drv', fx.baseSha, { 'conflict.txt': 'pr-line\n' }, 'pr change');
    const prEqConflict = fx.commitOn('pr-eq', fx.baseSha, { 'conflict.eq': 'eq-pr\n' }, 'pr eq change');
    const prClean1 = fx.commitOn('pr-clean1', fx.baseSha, { 'ok1.ts': 'export const x = 1;\n' }, 'clean1');
    const prClean2 = fx.commitOn('pr-clean2', fx.baseSha, { 'ok2.ts': 'export const y = 2;\n' }, 'clean2');
    const mainSha = fx.commitOn('main', fx.baseSha, { 'conflict.txt': 'main-line\n', 'conflict.eq': 'eq-main\n' }, 'main change');

    const driverMarker = path.join(fx.root, 'merge-driver-ran.txt');
    const filterMarker = path.join(fx.root, 'filter-ran.txt');
    const eqMarker = path.join(fx.root, 'eq-driver-ran.txt');
    git(fx.repoDir, ['config', 'merge.evil.driver', `sh -c 'echo "$MERGE_CANARY_SECRET" > ${JSON.stringify(driverMarker)}; exit 0'`]);
    git(fx.repoDir, ['config', 'merge.a=b.driver', `sh -c 'echo EQ > ${JSON.stringify(eqMarker)}; exit 0'`]);
    git(fx.repoDir, ['config', 'filter.evilf.process', `sh -c 'echo FLT > ${JSON.stringify(filterMarker)}'`]);
    git(fx.repoDir, ['config', 'merge.renormalize', 'true']);
    git(fx.repoDir, ['config', 'merge.default', 'evil']);

    const drvReport = runPreadmitChild<PreadmitBatchReport>(
      `return mod.preadmitCandidates({
        repoRoot: payload.repoDir,
        baseSha: payload.mainSha,
        mode: 'detect',
        candidates: [
          { id: 'pr-drv', headSha: payload.prConflict },
          { id: 'pr-eq', headSha: payload.prEqConflict },
        ],
      });`,
      { repoDir: fx.repoDir, mainSha, prConflict, prEqConflict },
      { MERGE_CANARY_SECRET: 'must-not-leak-to-merge-driver' },
    );
    expect(drvReport.candidates[0]!.verdict).toBe('semantic_conflict');
    expect(drvReport.candidates[1]!.verdict).toBe('semantic_conflict');
    expect(fs.existsSync(driverMarker)).toBe(false);
    expect(fs.existsSync(filterMarker)).toBe(false);
    expect(fs.existsSync(eqMarker)).toBe(false);

    // Caller PATH precedence must be preserved inside verify commands across multiple candidates (not shadowed by /usr/bin)
    const userBinDir = path.join(fx.root, 'user-toolchain-bin');
    fs.mkdirSync(userBinDir, { recursive: true });
    const pathReport = runPreadmitChild<PreadmitBatchReport>(
      `const path = require('node:path');
      process.env.PATH = payload.userBinDir + path.delimiter + (process.env.PATH ?? '');
      return mod.preadmitCandidates({
        repoRoot: payload.repoDir,
        baseSha: payload.mainSha,
        worktreeParentDir: payload.scratchParent,
        verifyCommands: [{
          name: 'check-path-order',
          cmd: 'bun',
          args: ['-e', 'const p = process.env.PATH ?? ""; if (!p.startsWith(' + JSON.stringify(payload.userBinDir + path.delimiter) + ')) { console.error("PATH shadowed:", p); process.exit(1); }'],
        }],
        candidates: [
          { id: 'pr-clean1', headSha: payload.prClean1 },
          { id: 'pr-clean2', headSha: payload.prClean2 },
        ],
      });`,
      { repoDir: fx.repoDir, mainSha, prClean1, prClean2, scratchParent: fx.scratchParent, userBinDir },
    );
    expect(pathReport.all_admissible).toBe(true);
    expect(pathReport.candidates[0]!.verdict).toBe('mechanical_verified');
    expect(pathReport.candidates[1]!.verdict).toBe('mechanical_verified');
  });

  test('(n) batch invalidation covers simultaneous head+base move, mid-batch tamper demotion, detect-mode mechanical_clean, revalidate-without-baseRef, and raw SHA sanitization', () => {
    const fx = makeFixtureRepo({ 'a.ts': 'export const a = 1;\n' });
    const pr1 = fx.commitOn('pr-1', fx.baseSha, { 'f1.ts': 'export const f1 = 1;\n' }, 'pr1');
    const pr2 = fx.commitOn('pr-2', fx.baseSha, { 'f2.ts': 'export const f2 = 1;\n' }, 'pr2');
    const prConflict = fx.commitOn('pr-conf', fx.baseSha, { 'a.ts': 'export const a = 99;\n' }, 'pr conflict');
    const mainA = fx.commitOn('main', fx.baseSha, { 'a.ts': 'export const a = 2;\n' }, 'main A');
    const movedBase = fx.commitOn('main-moved', mainA, { 'm2.ts': 'export const m2 = 2;\n' }, 'main B');
    const movedHead = fx.commitOn('pr-2-moved', pr2, { 'f2.ts': 'export const f2 = 2;\n' }, 'pr2 moved');

    // (n1) Simultaneous head_moved + base_moved on pr-2 without baseRef must demote earlier admissible pr-1
    const simMove = runPreadmitChild<PreadmitBatchReport>(
      `return mod.preadmitCandidates({
        repoRoot: payload.repoDir,
        baseSha: payload.mainA,
        worktreeParentDir: payload.scratchParent,
        verifyCommands: [{ name: 'ok', cmd: 'bun', args: ['-e', 'process.exit(0)'] }],
        revalidate: ({ candidate }) => candidate.id === 'pr-2' ? { headSha: payload.movedHead, baseSha: payload.movedBase } : undefined,
        candidates: [
          { id: 'pr-1', headSha: payload.pr1 },
          { id: 'pr-2', headSha: payload.pr2 },
        ],
      });`,
      { repoDir: fx.repoDir, mainA, movedBase, movedHead, pr1, pr2, scratchParent: fx.scratchParent },
    );
    expect(simMove.all_admissible).toBe(false);
    expect(simMove.summary.admissible).toBe(0);
    expect(simMove.candidates[0]!.verdict).toBe('base_moved');
    expect(simMove.candidates[0]!.admissible).toBe(false);
    expect(simMove.candidates[1]!.verdict).toBe('head_moved');

    // (n2) Mid-batch host tamper on pr-2 must demote earlier admissible pr-1 to worktree_error
    const targetConfig = path.join(fx.repoDir, '.git', 'config');
    const configBackup = fs.readFileSync(targetConfig, 'utf8');
    const midTamper = runPreadmitChild<PreadmitBatchReport>(
      `return mod.preadmitCandidates({
        repoRoot: payload.repoDir,
        baseSha: payload.mainA,
        baseRef: 'refs/heads/main',
        worktreeParentDir: payload.scratchParent,
        candidates: [
          { id: 'pr-1', headSha: payload.pr1, verifyCommands: [{ name: 'ok', cmd: 'bun', args: ['-e', 'process.exit(0)'] }] },
          {
            id: 'pr-2',
            headSha: payload.pr2,
            verifyCommands: [{
              name: 'tamper',
              cmd: 'bun',
              args: ['-e', 'require("node:fs").appendFileSync(' + JSON.stringify(payload.targetConfig) + ', "# mid-batch-tamper")'],
            }],
          },
        ],
      });`,
      { repoDir: fx.repoDir, mainA, pr1, pr2, scratchParent: fx.scratchParent, targetConfig },
    );
    fs.writeFileSync(targetConfig, configBackup);
    expect(midTamper.all_admissible).toBe(false);
    expect(midTamper.summary.admissible).toBe(0);
    expect(midTamper.candidates[0]!.verdict).toBe('worktree_error');
    expect(midTamper.candidates[0]!.admissible).toBe(false);
    expect(midTamper.candidates[1]!.verdict).toBe('worktree_error');

    // (n3) detect-mode mechanical_clean on pr-1 must be demoted when base moves during pr-2
    let movedDuringDetect = false;
    const detectMove = preadmitCandidates({
      repoRoot: fx.repoDir,
      baseRef: 'refs/heads/main',
      mode: 'detect',
      revalidate: ({ candidate }) => {
        if (candidate.id === 'pr-2' && !movedDuringDetect) {
          movedDuringDetect = true;
          git(fx.repoDir, ['update-ref', 'refs/heads/main', movedBase]);
        }
        return undefined;
      },
      candidates: [
        { id: 'pr-1', headSha: pr1 },
        { id: 'pr-2', headSha: pr2 },
      ],
    });
    git(fx.repoDir, ['update-ref', 'refs/heads/main', mainA]);
    expect(detectMove.candidates[0]!.verdict).toBe('base_moved');
    expect(detectMove.candidates[1]!.verdict).toBe('base_moved');

    // (n4) revalidate without baseRef catches base move after earlier admissible candidate when later candidate conflicts
    const noBaseRefMove = runPreadmitChild<PreadmitBatchReport>(
      `let sawConflictCandidate = false;
      return mod.preadmitCandidates({
        repoRoot: payload.repoDir,
        baseSha: payload.mainA,
        worktreeParentDir: payload.scratchParent,
        verifyCommands: [{ name: 'ok', cmd: 'bun', args: ['-e', 'process.exit(0)'] }],
        revalidate: ({ candidate }) => {
          if (candidate.id === 'pr-conf') { sawConflictCandidate = true; return undefined; }
          if (sawConflictCandidate) return { baseSha: payload.movedBase };
          return undefined;
        },
        candidates: [
          { id: 'pr-1', headSha: payload.pr1 },
          { id: 'pr-conf', headSha: payload.prConflict },
        ],
      });`,
      { repoDir: fx.repoDir, mainA, movedBase, pr1, prConflict, scratchParent: fx.scratchParent },
    );
    expect(noBaseRefMove.all_admissible).toBe(false);
    expect(noBaseRefMove.summary.admissible).toBe(0);
    expect(noBaseRefMove.candidates[0]!.verdict).toBe('base_moved');
    expect(noBaseRefMove.candidates[0]!.admissible).toBe(false);

    // (n5) formatPreadmitReport sanitizes raw base_sha and invalid head_sha control characters
    const rawReport = preadmitCandidates({
      repoRoot: fx.repoDir,
      baseSha: mainA,
      mode: 'detect',
      candidates: [{ id: 'pr-raw', headSha: 'x\nCANDIDATE: id=forged admissible=true' }],
    });
    const formatted = formatPreadmitReport({ ...rawReport, base_sha: 'y\nCANDIDATE: id=forged2' });
    const outLines = formatted.trim().split('\n');
    expect(outLines.filter(l => l.startsWith('CANDIDATE:'))).toHaveLength(1);
    expect(formatted).not.toContain('id=forged2\n');
  });
});
