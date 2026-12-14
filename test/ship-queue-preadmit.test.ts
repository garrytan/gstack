import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  formatPreadmitReport,
  parseCandidateSpec,
  parseMergeTreeOutput,
  preadmitCandidate,
  preadmitCandidates,
  type PreadmitBatchReport,
} from '../crew/lib/ship-queue-preadmit';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { gitEnv } from './helpers/git-env';
import { ratchetViolations } from './helpers/module-size';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const CLI_PATH = path.join(REPO_ROOT, 'crew', 'bin', 'gstack-ship-preadmit');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface FixtureRepo {
  dir: string;
  git: (...args: string[]) => string;
  write: (rel: string, text: string) => void;
  commit: (message: string) => string;
  refsSnapshot: () => string;
  worktreeCount: () => number;
}

function createFixtureRepo(): FixtureRepo {
  const dir = makeTempDir('gstack-preadmit-repo-');
  const git = (...args: string[]): string => {
    const r = spawnSync('git', args, { cwd: dir, env: gitEnv(), encoding: 'utf8', timeout: 30_000 });
    if (r.status !== 0 || r.error) {
      throw new Error(`git ${args.join(' ')} failed (${r.status}): ${r.stderr || r.error?.message}`);
    }
    return (r.stdout ?? '').trim();
  };
  const write = (rel: string, text: string): void => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text, 'utf8');
  };
  const commit = (message: string): string => {
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const refsSnapshot = (): string => git('for-each-ref', '--format=%(refname) %(objectname)');
  const worktreeCount = (): number => git('worktree', 'list', '--porcelain').split(/\r?\n/).filter(l => l.startsWith('worktree ')).length;

  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture Runner');
  git('config', 'user.email', 'fixture@example.com');
  write('src/math.ts', 'export function compute(x: number): number { return x * 2; }\n');
  write('src/app.ts', 'import { compute } from "./math";\nexport function run(): number { return compute(5); }\n');
  write('check.ts', 'import { run } from "./src/app";\nif (run() !== 10) { console.error("expected 10, got", run()); process.exit(1); }\nconsole.log("ok:10");\n');
  commit('seed base');

  return { dir, git, write, commit, refsSnapshot, worktreeCount };
}

function runCli(args: string[], cwd: string): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [...bunIsolationArgs(), CLI_PATH, ...args], {
    cwd,
    env: gitEnv(),
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

describe('ship-queue-preadmit proactive conflict detection and disposable isolation', () => {
  test('(a) clean up-to-date candidate returns clean_current without creating a worktree', () => {
    const repo = createFixtureRepo();
    const baseSha = repo.git('rev-parse', 'refs/heads/main');
    repo.git('checkout', '-q', '-b', 'feat-current');
    repo.write('src/extra.ts', 'export const extra = 1;\n');
    const headSha = repo.commit('add extra file on current base');
    const headTree = repo.git('rev-parse', `${headSha}^{tree}`);
    const beforeRefs = repo.refsSnapshot();

    const result = preadmitCandidate({
      repoRoot: repo.dir,
      baseSha,
      baseRef: 'refs/heads/main',
      candidate: { id: 'pr-101', pr: 101, headSha, headRef: 'refs/heads/feat-current', owner: 'owner-a' },
      verifyCommands: [{ name: 'smoke', cmd: 'bun', args: ['check.ts'] }],
    });

    expect(result.merge_classification).toBe('clean_current');
    expect(result.verdict).toBe('clean_current');
    expect(result.admissible).toBe(true);
    expect(result.route_to_owner).toBe(false);
    expect(result.behind_count).toBe(0);
    expect(result.ahead_count).toBe(1);
    expect(result.merged_tree_sha).toBe(headTree);
    expect(result.head_tree_sha).toBe(headTree);
    expect(result.worktree_used).toBe(false);
    expect(result.worktree_cleaned).toBe(true);
    expect(result.owner_handoff).toBeNull();
    expect(repo.refsSnapshot()).toBe(beforeRefs);
    expect(repo.worktreeCount()).toBe(1);
  });

  test('(b) behind-base disjoint change materializes in disposable worktree and passes targeted verification (mechanical_verified)', () => {
    const repo = createFixtureRepo();
    const scratchParent = makeTempDir('gstack-preadmit-wt-');
    repo.git('checkout', '-q', '-b', 'feat-disjoint');
    repo.write('src/feature.ts', 'export const label = "disjoint";\n');
    repo.write('.env', 'HOSTILE_DOTENV_LEAK=should_never_load\n');
    repo.write('bunfig.toml', 'preload = ["./nonexistent-hostile-preload.ts"]\n');
    const headSha = repo.commit('add disjoint feature with hostile dotenv and bunfig');

    repo.git('checkout', '-q', 'main');
    repo.write('src/main-only.ts', 'export const mainVersion = 2;\n');
    const baseSha = repo.commit('advance main on disjoint file');
    const beforeRefs = repo.refsSnapshot();
    const callerHeadBefore = repo.git('rev-parse', 'HEAD');

    let observedFilesInWorktree: string[] = [];
    const result = preadmitCandidate({
      repoRoot: repo.dir,
      baseSha,
      baseRef: 'refs/heads/main',
      worktreeParentDir: scratchParent,
      candidate: { id: 'pr-102', pr: 102, headSha, headRef: 'refs/heads/feat-disjoint', owner: 'owner-b' },
      verifyCommands: [
        { name: 'app-check', cmd: 'bun', args: ['check.ts'] },
        {
          name: 'isolation-check',
          cmd: 'bun',
          args: ['-e', 'if (process.env.HOSTILE_DOTENV_LEAK) process.exit(9); console.log("isolated");'],
        },
      ],
      onBeforeVerify: ({ worktreeDir }) => {
        observedFilesInWorktree = fs.readdirSync(path.join(worktreeDir, 'src')).sort();
      },
    });

    expect(result.merge_classification).toBe('mechanical_clean');
    expect(result.verdict).toBe('mechanical_verified');
    expect(result.admissible).toBe(true);
    expect(result.route_to_owner).toBe(false);
    expect(result.behind_count).toBe(1);
    expect(result.ahead_count).toBe(1);
    expect(result.merged_tree_sha).toMatch(/^[0-9a-f]{40}$/);
    expect(result.merged_tree_sha).not.toBe(result.head_tree_sha);
    expect(observedFilesInWorktree).toEqual(['app.ts', 'feature.ts', 'main-only.ts', 'math.ts']);
    expect(result.verification_runs).toHaveLength(2);
    expect(result.verification_runs.every(r => r.ok)).toBe(true);
    expect(result.worktree_used).toBe(true);
    expect(result.worktree_cleaned).toBe(true);
    expect(result.owner_handoff).toBeNull();
    expect(fs.readdirSync(scratchParent)).toEqual([]);
    expect(repo.worktreeCount()).toBe(1);
    expect(repo.refsSnapshot()).toBe(beforeRefs);
    expect(repo.git('rev-parse', 'HEAD')).toBe(callerHeadBefore);
    expect(repo.git('status', '--porcelain')).toBe('');
  });

  test('(c) behind-base clean 3-way merge that breaks semantics fails closed and routes to owner (mechanical_test_failed)', () => {
    const repo = createFixtureRepo();
    const scratchParent = makeTempDir('gstack-preadmit-wt-');
    // PR adds a consumer expecting compute(5) === 10.
    repo.git('checkout', '-q', '-b', 'feat-semantic-break');
    repo.write('src/consumer.ts', 'import { compute } from "./math";\nexport const total = compute(5);\n');
    repo.write('consumer-check.ts', 'import { total } from "./src/consumer";\nif (total !== 10) { console.error("semantic regression:", total); process.exit(1); }\n');
    const headSha = repo.commit('add consumer assuming compute multiplies by 2');

    // Main changes compute() in src/math.ts (different file -> clean 3-way merge, broken semantics!).
    repo.git('checkout', '-q', 'main');
    repo.write('src/math.ts', 'export function compute(x: number): number { return x * 3; }\n');
    const baseSha = repo.commit('change compute multiplier to 3 on main');
    const beforeRefs = repo.refsSnapshot();

    const result = preadmitCandidate({
      repoRoot: repo.dir,
      baseSha,
      baseRef: 'refs/heads/main',
      worktreeParentDir: scratchParent,
      candidate: { id: 'pr-103', pr: 103, headSha, headRef: 'refs/heads/feat-semantic-break', owner: 'owner-c' },
      verifyCommands: [{ name: 'targeted-consumer-test', cmd: 'bun', args: ['consumer-check.ts'] }],
    });

    expect(result.merge_classification).toBe('mechanical_clean');
    expect(result.verdict).toBe('mechanical_test_failed');
    expect(result.admissible).toBe(false);
    expect(result.route_to_owner).toBe(true);
    expect(result.verification_runs).toHaveLength(1);
    expect(result.verification_runs[0]!.ok).toBe(false);
    expect(result.verification_runs[0]!.exit_code).toBe(1);
    expect(result.verification_runs[0]!.output_tail).toContain('semantic regression: 15');
    expect(result.owner_handoff).not.toBeNull();
    expect(result.owner_handoff!.reason).toBe('mechanical_test_failed');
    expect(result.owner_handoff!.owner).toBe('owner-c');
    expect(result.owner_handoff!.failed_command?.name).toBe('targeted-consumer-test');
    expect(result.worktree_used).toBe(true);
    expect(result.worktree_cleaned).toBe(true);
    expect(fs.readdirSync(scratchParent)).toEqual([]);
    expect(repo.worktreeCount()).toBe(1);
    expect(repo.refsSnapshot()).toBe(beforeRefs);
  });

  test('(c2) verification command timeout and bun isolation override both fail closed with cleanup', () => {
    const repo = createFixtureRepo();
    const scratchParent = makeTempDir('gstack-preadmit-wt-');
    repo.git('checkout', '-q', '-b', 'feat-timeout');
    repo.write('src/side.ts', 'export const side = true;\n');
    const headSha = repo.commit('add side file');
    repo.git('checkout', '-q', 'main');
    repo.write('src/other.ts', 'export const other = true;\n');
    const baseSha = repo.commit('advance main');

    const timedOut = preadmitCandidate({
      repoRoot: repo.dir,
      baseSha,
      worktreeParentDir: scratchParent,
      candidate: { id: 'pr-timeout', headSha },
      verifyCommands: [{ name: 'slow-cmd', cmd: 'bun', args: ['-e', 'Bun.sleepSync(5000);'], timeoutMs: 250 }],
    });
    expect(timedOut.verdict).toBe('mechanical_test_failed');
    expect(timedOut.route_to_owner).toBe(true);
    expect(timedOut.verification_runs[0]!.timed_out).toBe(true);
    expect(timedOut.worktree_cleaned).toBe(true);
    expect(fs.readdirSync(scratchParent)).toEqual([]);
    expect(repo.worktreeCount()).toBe(1);

    const overrideAttempt = preadmitCandidate({
      repoRoot: repo.dir,
      baseSha,
      worktreeParentDir: scratchParent,
      candidate: { id: 'pr-override', headSha },
      verifyCommands: [{ name: 'bad-config', cmd: 'bun', args: ['--config=bunfig.toml', '-e', '1'] }],
    });
    expect(overrideAttempt.verdict).toBe('mechanical_test_failed');
    expect(overrideAttempt.verification_runs[0]!.output_tail).toContain('isolation flags');
    expect(overrideAttempt.worktree_cleaned).toBe(true);
  });

  test('(d) overlapping hunk conflict detects exact conflicting paths, emits owner handoff, and performs zero destructive edits', () => {
    const repo = createFixtureRepo();
    repo.git('checkout', '-q', '-b', 'feat-conflict');
    repo.write('src/math.ts', 'export function compute(x: number): number { return x * 10; }\n');
    repo.write('docs/with space.txt', 'branch version\n');
    const headSha = repo.commit('edit compute and spaced doc on branch');

    repo.git('checkout', '-q', 'main');
    repo.write('src/math.ts', 'export function compute(x: number): number { return x + 99; }\n');
    repo.write('docs/with space.txt', 'main version\n');
    const baseSha = repo.commit('conflicting edit on main');
    const beforeRefs = repo.refsSnapshot();

    const result = preadmitCandidate({
      repoRoot: repo.dir,
      baseSha,
      baseRef: 'refs/heads/main',
      candidate: { id: 'pr-104', pr: 104, headSha, headRef: 'refs/heads/feat-conflict', owner: 'owner-d' },
      verifyCommands: [{ name: 'should-not-run', cmd: 'bun', args: ['-e', 'process.exit(0)'] }],
    });

    expect(result.merge_classification).toBe('semantic_conflict');
    expect(result.verdict).toBe('semantic_conflict');
    expect(result.admissible).toBe(false);
    expect(result.route_to_owner).toBe(true);
    expect(result.conflicting_files).toEqual(['docs/with space.txt', 'src/math.ts']);
    expect(result.conflict_messages.length).toBeGreaterThanOrEqual(2);
    expect(result.conflict_summary).toContain('2 conflicting paths');
    expect(result.verification_runs).toEqual([]);
    expect(result.worktree_used).toBe(false);
    expect(result.worktree_cleaned).toBe(true);
    expect(result.owner_handoff).not.toBeNull();
    expect(result.owner_handoff!.reason).toBe('semantic_conflict');
    expect(result.owner_handoff!.owner).toBe('owner-d');
    expect(result.owner_handoff!.conflicting_files).toEqual(['docs/with space.txt', 'src/math.ts']);
    expect(result.owner_handoff!.action_required).toContain(baseSha.slice(0, 12));
    expect(repo.refsSnapshot()).toBe(beforeRefs);
    expect(repo.worktreeCount()).toBe(1);
  });

  test('(e) head moving mid-check fails closed as head_moved and cleans up worktree', () => {
    const repo = createFixtureRepo();
    const scratchParent = makeTempDir('gstack-preadmit-wt-');
    repo.git('checkout', '-q', '-b', 'feat-moves');
    repo.write('src/move.ts', 'export const v = 1;\n');
    const pinnedHead = repo.commit('initial candidate head');
    repo.write('src/move.ts', 'export const v = 2;\n');
    const newerHead = repo.commit('second candidate commit');

    repo.git('checkout', '-q', 'main');
    // Reset feat-moves back to pinnedHead so pre-check matches, then move it mid-check.
    repo.git('branch', '-f', 'feat-moves', pinnedHead);
    repo.write('src/main-bump.ts', 'export const m = 1;\n');
    const baseSha = repo.commit('advance main');

    const result = preadmitCandidate({
      repoRoot: repo.dir,
      baseSha,
      baseRef: 'refs/heads/main',
      worktreeParentDir: scratchParent,
      candidate: { id: 'pr-105', headSha: pinnedHead, headRef: 'refs/heads/feat-moves' },
      verifyCommands: [
        {
          name: 'pass-while-head-moves',
          cmd: 'bun',
          args: [
            '-e',
            `import { spawnSync } from 'node:child_process'; const r = spawnSync('git', ['update-ref', 'refs/heads/feat-moves', ${JSON.stringify(newerHead)}], { cwd: ${JSON.stringify(repo.dir)}, timeout: 10000 }); process.exit(r.status ?? 1);`,
          ],
        },
      ],
    });

    expect(result.verdict).toBe('head_moved');
    expect(result.admissible).toBe(false);
    expect(result.observed_head_sha).toBe(newerHead);
    expect(result.head_sha).toBe(pinnedHead);
    expect(result.worktree_used).toBe(true);
    expect(result.worktree_cleaned).toBe(true);
    expect(fs.readdirSync(scratchParent)).toEqual([]);
    expect(repo.worktreeCount()).toBe(1);
  });

  test('(e2) base moving mid-check fails closed as base_moved and cleans up worktree', () => {
    const repo = createFixtureRepo();
    const scratchParent = makeTempDir('gstack-preadmit-wt-');
    repo.git('checkout', '-q', '-b', 'feat-base-moves');
    repo.write('src/bm.ts', 'export const bm = 1;\n');
    const headSha = repo.commit('feature commit');

    repo.git('checkout', '-q', 'main');
    repo.write('src/base1.ts', 'export const b = 1;\n');
    const pinnedBase = repo.commit('base 1');
    repo.write('src/base2.ts', 'export const b = 2;\n');
    const advancedBase = repo.commit('base 2');
    repo.git('checkout', '-q', '--detach', pinnedBase);
    repo.git('branch', '-f', 'main', pinnedBase);

    const result = preadmitCandidate({
      repoRoot: repo.dir,
      baseSha: pinnedBase,
      baseRef: 'refs/heads/main',
      worktreeParentDir: scratchParent,
      candidate: { id: 'pr-106', headSha, headRef: 'refs/heads/feat-base-moves' },
      verifyCommands: [
        {
          name: 'pass-while-base-moves',
          cmd: 'bun',
          args: [
            '-e',
            `import { spawnSync } from 'node:child_process'; const r = spawnSync('git', ['update-ref', 'refs/heads/main', ${JSON.stringify(advancedBase)}], { cwd: ${JSON.stringify(repo.dir)}, timeout: 10000 }); process.exit(r.status ?? 1);`,
          ],
        },
      ],
    });

    expect(result.verdict).toBe('base_moved');
    expect(result.admissible).toBe(false);
    expect(result.observed_base_sha).toBe(advancedBase);
    expect(result.base_sha).toBe(pinnedBase);
    expect(result.worktree_used).toBe(true);
    expect(result.worktree_cleaned).toBe(true);
    expect(fs.readdirSync(scratchParent)).toEqual([]);
    expect(repo.worktreeCount()).toBe(1);
  });

  test('(f) disposable worktree is unconditionally removed even when an exception interrupts isolation', () => {
    const repo = createFixtureRepo();
    const scratchParent = makeTempDir('gstack-preadmit-wt-');
    repo.git('checkout', '-q', '-b', 'feat-throw');
    repo.write('src/throw.ts', 'export const t = 1;\n');
    const headSha = repo.commit('feature commit');
    repo.git('checkout', '-q', 'main');
    repo.write('src/main-step.ts', 'export const s = 1;\n');
    const baseSha = repo.commit('advance main');

    let capturedWorktreeDir = '';
    expect(() =>
      preadmitCandidate({
        repoRoot: repo.dir,
        baseSha,
        worktreeParentDir: scratchParent,
        candidate: { id: 'pr-throw', headSha },
        verifyCommands: [{ name: 'smoke', cmd: 'bun', args: ['check.ts'] }],
        onBeforeVerify: ({ worktreeDir }) => {
          capturedWorktreeDir = worktreeDir;
          expect(fs.existsSync(worktreeDir)).toBe(true);
          throw new Error('simulated mid-isolation crash');
        },
      }),
    ).toThrow('simulated mid-isolation crash');

    expect(capturedWorktreeDir).not.toBe('');
    expect(fs.existsSync(capturedWorktreeDir)).toBe(false);
    expect(fs.readdirSync(scratchParent)).toEqual([]);
    expect(repo.worktreeCount()).toBe(1);
  });

  test('(f2) dependency drift fails closed when checkout node_modules cannot vouch for merged tree', () => {
    const repo = createFixtureRepo();
    const scratchParent = makeTempDir('gstack-preadmit-wt-');
    repo.write('package.json', JSON.stringify({ name: 'fixture', dependencies: { a: '1.0.0' } }, null, 2) + '\n');
    repo.commit('add package.json');
    fs.mkdirSync(path.join(repo.dir, 'node_modules', 'a'), { recursive: true });

    repo.git('checkout', '-q', '-b', 'feat-dep-bump');
    repo.write('package.json', JSON.stringify({ name: 'fixture', dependencies: { a: '2.0.0' } }, null, 2) + '\n');
    const headSha = repo.commit('bump dependency');

    repo.git('checkout', '-q', 'main');
    repo.write('src/main-note.ts', 'export const n = 1;\n');
    const baseSha = repo.commit('advance main');

    const result = preadmitCandidate({
      repoRoot: repo.dir,
      baseSha,
      worktreeParentDir: scratchParent,
      candidate: { id: 'pr-dep', headSha, owner: 'owner-dep' },
      verifyCommands: [{ name: 'smoke', cmd: 'bun', args: ['check.ts'] }],
    });

    expect(result.verdict).toBe('dependency_drift');
    expect(result.admissible).toBe(false);
    expect(result.route_to_owner).toBe(true);
    expect(result.owner_handoff?.drifted_manifests).toEqual(['package.json dependencies']);
    expect(result.worktree_cleaned).toBe(true);
    expect(fs.readdirSync(scratchParent)).toEqual([]);
    expect(repo.worktreeCount()).toBe(1);
  });

  test('(g) batch multi-candidate evaluation and CLI detect/check JSON output and exit codes', () => {
    const repo = createFixtureRepo();
    repo.git('checkout', '-q', '-b', 'feat-clean-behind');
    repo.write('src/clean-behind.ts', 'export const c = 1;\n');
    const behindCleanSha = repo.commit('disjoint change');

    repo.git('checkout', '-q', 'main');
    repo.git('checkout', '-q', '-b', 'feat-dirty');
    repo.write('src/math.ts', 'export function compute(x: number): number { return x * 9; }\n');
    const dirtySha = repo.commit('conflicting math change');

    repo.git('checkout', '-q', 'main');
    repo.write('src/math.ts', 'export function compute(x: number): number { return x * 2; /* comment */ }\n');
    const baseSha = repo.commit('advance main math');

    repo.git('checkout', '-q', '-b', 'feat-up-to-date');
    repo.write('src/fresh.ts', 'export const fresh = true;\n');
    const currentSha = repo.commit('fresh change on current main');
    repo.git('checkout', '-q', 'main');

    const batch = preadmitCandidates({
      repoRoot: repo.dir,
      baseSha,
      baseRef: 'refs/heads/main',
      verifyCommands: [{ name: 'smoke', cmd: 'bun', args: ['check.ts'] }],
      candidates: [
        { id: '201', pr: 201, headSha: currentSha, headRef: 'refs/heads/feat-up-to-date' },
        { id: '202', pr: 202, headSha: behindCleanSha, headRef: 'refs/heads/feat-clean-behind' },
        { id: '203', pr: 203, headSha: dirtySha, headRef: 'refs/heads/feat-dirty', owner: 'owner-dirty' },
      ],
    });

    expect(batch.all_admissible).toBe(false);
    expect(batch.summary).toMatchObject({
      total: 3,
      admissible: 2,
      clean_current: 1,
      mechanical_verified: 1,
      semantic_conflict: 1,
      route_to_owner: 1,
    });
    const rendered = formatPreadmitReport(batch);
    expect(rendered).toContain('PREADMIT: mode=isolate');
    expect(rendered).toContain('verdict=semantic_conflict');

    // CLI check on admissible subset exits 0 with valid JSON.
    const okCli = runCli([
      'check',
      '--repo', repo.dir,
      '--base-sha', baseSha,
      '--base-ref', 'refs/heads/main',
      '--candidate', `201=${currentSha}@refs/heads/feat-up-to-date`,
      '--candidate', `202=${behindCleanSha}@refs/heads/feat-clean-behind`,
      '--verify-bun', 'check.ts',
      '--json',
    ], repo.dir);
    expect(okCli.status).toBe(0);
    const parsedOk = JSON.parse(okCli.stdout) as PreadmitBatchReport;
    expect(parsedOk.all_admissible).toBe(true);
    expect(parsedOk.summary.admissible).toBe(2);

    // CLI detect with conflicting candidate exits 1 and includes owner handoff.
    const conflictCli = runCli([
      'detect',
      '--repo', repo.dir,
      '--base-sha', baseSha,
      '--candidate', `203=${dirtySha}@refs/heads/feat-dirty#owner-dirty`,
      '--json',
    ], repo.dir);
    expect(conflictCli.status).toBe(1);
    const parsedConflict = JSON.parse(conflictCli.stdout) as PreadmitBatchReport;
    expect(parsedConflict.candidates[0]!.verdict).toBe('semantic_conflict');
    expect(parsedConflict.candidates[0]!.route_to_owner).toBe(true);
    expect(parsedConflict.candidates[0]!.owner_handoff?.owner).toBe('owner-dirty');

    // Invalid SHA rejected with exit 2.
    const badCli = runCli(['detect', '--repo', repo.dir, '--base-sha', 'not-a-sha', '--candidate', `1=${currentSha}`], repo.dir);
    expect(badCli.status).toBe(2);
    expect(repo.worktreeCount()).toBe(1);
  });

  test('(b2) clean non-overlapping hunks in the same file pass disposable isolation (mechanical_verified)', () => {
    const repo = createFixtureRepo();
    const scratchParent = makeTempDir('gstack-preadmit-wt-');
    repo.write('src/shared.ts', Array.from({ length: 12 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join('\n') + '\n');
    repo.commit('seed multi-line shared module');

    repo.git('checkout', '-q', '-b', 'feat-bottom-edit');
    repo.write('src/shared.ts', [
      ...Array.from({ length: 11 }, (_, i) => `export const line${i + 1} = ${i + 1};`),
      'export const line12 = 120;',
    ].join('\n') + '\n');
    const headSha = repo.commit('edit bottom of shared module');

    repo.git('checkout', '-q', 'main');
    repo.write('src/shared.ts', [
      'export const line1 = 10;',
      ...Array.from({ length: 11 }, (_, i) => `export const line${i + 2} = ${i + 2};`),
    ].join('\n') + '\n');
    const baseSha = repo.commit('edit top of shared module on main');

    const result = preadmitCandidate({
      repoRoot: repo.dir,
      baseSha,
      baseRef: 'refs/heads/main',
      worktreeParentDir: scratchParent,
      candidate: { id: 'pr-shared-clean', headSha, headRef: 'refs/heads/feat-bottom-edit' },
      verifyCommands: [{
        name: 'merged-hunks-check',
        cmd: 'bun',
        args: ['-e', 'const m = await import("./src/shared.ts"); if (m.line1 !== 10 || m.line12 !== 120) process.exit(1);'],
      }],
    });

    expect(result.merge_classification).toBe('mechanical_clean');
    expect(result.verdict).toBe('mechanical_verified');
    expect(result.admissible).toBe(true);
    expect(result.worktree_cleaned).toBe(true);
    expect(fs.readdirSync(scratchParent)).toEqual([]);
  });

  test('pure parsers handle merge-tree NUL output, unrelated histories, and candidate specs', () => {
    const clean = parseMergeTreeOutput(0, ['a'.repeat(40), '', '1', 'src/a.ts', 'Auto-merging', 'Auto-merging src/a.ts\n', ''].join('\0'), '');
    expect(clean.ok).toBe(true);
    expect(clean.mergedTreeSha).toBe('a'.repeat(40));
    expect(clean.infoMessages).toEqual(['Auto-merging src/a.ts']);

    const unrelated = parseMergeTreeOutput(128, '', 'fatal: refusing to merge unrelated histories\n');
    expect(unrelated.ok).toBe(false);
    expect(unrelated.conflict).toBe(true);
    expect(unrelated.unrelatedHistories).toBe(true);

    const parsedSpec = parseCandidateSpec(`pr#42=${'b'.repeat(40)}@refs/heads/my-branch#owner-x`);
    expect(parsedSpec).toEqual({
      id: 'pr#42',
      pr: 42,
      headSha: 'b'.repeat(40),
      headRef: 'refs/heads/my-branch',
      owner: 'owner-x',
    });
    expect(() => parseCandidateSpec('bad-spec')).toThrow();
  });

  test('(h) new preadmit module and CLI satisfy module-size ratchet limits (<=800 lines, <=150 per function)', () => {
    const violations = ratchetViolations(
      {
        newModules: [
          { file: 'crew/lib/ship-queue-preadmit.ts', movedFrom: 'proactive conflict detection and disposable pre-admission isolation' },
          { file: 'crew/bin/gstack-ship-preadmit', movedFrom: 'thin CLI entrypoint for proactive pre-admission isolation' },
        ],
        residualFiles: [],
        allowlist: [],
      },
      file => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'),
    );
    expect(violations).toEqual([]);
  });
});
