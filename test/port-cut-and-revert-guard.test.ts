import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { spawnSync } from '../lib/spawn-sync';

const ROOT = path.resolve(import.meta.dir, '..');
const PORT_BIN = path.join(ROOT, 'bin', 'gstack-port');
const BUN = process.execPath;

const tempDirs: string[] = [];

function makeTempDir(prefix = 'gstack-port-pr4-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
});

function git(cwd: string, args: string[], extraEnv?: Record<string, string>): string {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Port Test',
      GIT_AUTHOR_EMAIL: 'port-test@example.com',
      GIT_COMMITTER_NAME: 'Port Test',
      GIT_COMMITTER_EMAIL: 'port-test@example.com',
      GIT_TERMINAL_PROMPT: '0',
      ...extraEnv,
    },
  });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${r.status}): ${r.stderr}\n${r.stdout}`);
  }
  return r.stdout.trim();
}

function writeFileRel(repo: string, rel: string, content: string | Buffer, mode?: number): void {
  const full = path.join(repo, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  if (mode !== undefined) fs.chmodSync(full, mode);
}

function commitAll(repo: string, msg: string): string {
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', msg]);
  return git(repo, ['rev-parse', 'HEAD']);
}

function initRepo(branch = 'main'): { repo: string; stateRoot: string; root: string } {
  const root = makeTempDir();
  const repo = path.join(root, 'repo');
  const stateRoot = path.join(root, 'state');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  git(repo, ['init', '-q', '-b', branch]);
  return { repo, stateRoot, root };
}

function runPort(
  args: string[],
  opts: { cwd: string; stateRoot: string; env?: Record<string, string | undefined>; timeout?: number },
): { status: number | null; stdout: string; stderr: string; json: () => any } {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.CI;
  delete env.GITHUB_ACTIONS;
  delete env.GITHUB_BASE_REF;
  delete env.GITHUB_EVENT_NAME;
  delete env.GSTACK_PORT_CI_EVENT;
  env.GSTACK_STATE_ROOT = opts.stateRoot;
  env.GSTACK_HOME = opts.stateRoot;
  env.GIT_AUTHOR_NAME = 'Port Test';
  env.GIT_AUTHOR_EMAIL = 'port-test@example.com';
  env.GIT_COMMITTER_NAME = 'Port Test';
  env.GIT_COMMITTER_EMAIL = 'port-test@example.com';
  if (opts.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  const r = spawnSync(BUN, [...bunIsolationArgs(), PORT_BIN, ...args], {
    cwd: opts.cwd,
    encoding: 'utf8',
    timeout: opts.timeout ?? 60_000,
    env,
  });
  const stdout = r.stdout ?? '';
  const stderr = r.stderr ?? '';
  return { status: r.status, stdout, stderr, json: () => JSON.parse(stdout) };
}

describe('gstack-port PR 4: always-3-way cut, fail-closed base fetch, and content guards', () => {
  test('1. catches stale-blob overwrite + base-added file deletion even after merging live base (behind=0)', () => {
    const { repo, stateRoot } = initRepo();
    writeFileRel(repo, 'src/core.ts', 'export const core = "v0";\n');
    writeFileRel(repo, 'src/util.ts', 'export const util = "v0";\n');
    writeFileRel(
      repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'], test_globs: ['tests/**/*.test.ts'] },
      }),
    );
    const a0 = commitAll(repo, 'base A0');
    git(repo, ['branch', 'port/main', a0]);

    // Advance main 16 commits (A0 -> B), editing core.ts & util.ts and adding new source + test files
    for (let i = 1; i <= 14; i += 1) {
      writeFileRel(repo, 'src/core.ts', `export const core = "v${i}";\n`);
      commitAll(repo, `main advance ${i}`);
    }
    writeFileRel(repo, 'src/util.ts', 'export const util = "v15";\n');
    commitAll(repo, 'main advance 15');
    writeFileRel(repo, 'src/added_on_base.ts', 'export const added = true;\n');
    writeFileRel(repo, 'tests/added_on_base.test.ts', 'export const t = 1;\n');
    const bSha = commitAll(repo, 'main advance 16 (adds new files)');

    // PR branched at A0 merges B (behind=0, clean merge-tree), then overwrites core/util back to A0 blobs and deletes B-added files
    git(repo, ['checkout', '-q', '-b', 'pr/stale-overwrite', a0]);
    writeFileRel(repo, 'src/feature.ts', 'export const feature = 1;\n');
    commitAll(repo, 'pr work on A0');
    git(repo, ['merge', '-q', '--no-edit', bSha]);
    git(repo, ['checkout', a0, '--', 'src/core.ts', 'src/util.ts']);
    git(repo, ['rm', '-q', 'src/added_on_base.ts', 'tests/added_on_base.test.ts']);
    commitAll(repo, 'evil stale overwrite after merge');

    const res = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: repo, stateRoot });
    expect(res.status).toBe(1);
    const body = res.json();
    expect(body.error.code).toBe('PORT_SLICE_BLOB_REVERT');
    expect(body.result.behind_base).toBe(0);
    const byPath = new Map<string, any>(body.result.blob_reverts.map((r: any) => [r.path, r]));
    expect(byPath.get('src/core.ts')?.kind).toBe('superseded_base_blob');
    expect(byPath.get('src/core.ts')?.superseding_commit).toMatch(/^[0-9a-f]{40}$/);
    expect(byPath.get('src/util.ts')?.kind).toBe('superseded_base_blob');
    expect(byPath.get('src/added_on_base.ts')?.kind).toBe('base_changed_file_deleted');
    expect(byPath.get('tests/added_on_base.test.ts')?.kind).toBe('base_changed_file_deleted');
  }, 30_000);

  test('2. post-sync one-parent PR overwriting to base~10 blob is caught via windowFloor', () => {
    const { repo, stateRoot } = initRepo();
    writeFileRel(repo, 'src/engine.ts', 'export const rev = 0;\n');
    writeFileRel(
      repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
      }),
    );
    commitAll(repo, 'rev 0');
    let rev2Sha = '';
    for (let i = 1; i <= 12; i += 1) {
      writeFileRel(repo, 'src/engine.ts', `export const rev = ${i};\n`);
      const sha = commitAll(repo, `rev ${i}`);
      if (i === 2) rev2Sha = sha;
    }
    // Trunk synced base (merge-base(base, trunk) === base)
    git(repo, ['branch', 'port/main', 'main']);

    // Single-parent PR directly on live main overwrites src/engine.ts back to rev 2 (base~10)
    git(repo, ['checkout', '-q', '-b', 'pr/post-sync-revert', 'main']);
    git(repo, ['checkout', rev2Sha, '--', 'src/engine.ts']);
    commitAll(repo, 'single-parent stale overwrite');

    const res = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: repo, stateRoot });
    expect(res.status).toBe(1);
    const body = res.json();
    expect(body.error.code).toBe('PORT_SLICE_BLOB_REVERT');
    expect(body.result.blob_reverts).toHaveLength(1);
    expect(body.result.blob_reverts[0].path).toBe('src/engine.ts');
    expect(body.result.blob_reverts[0].kind).toBe('superseded_base_blob');
  }, 30_000);

  test('3. unsynced-trunk overwrite caught; 3-way merge, final file_part, cherry-pick, and clean 3-way replay pass', () => {
    const { repo, stateRoot } = initRepo();
    const baseLines = [
      'line1 = a',
      'line2 = keep',
      'line3 = keep',
      'line4 = keep',
      'line5 = keep',
      'line6 = b',
      '',
    ].join('\n');
    writeFileRel(repo, 'src/shared.ts', baseLines);
    writeFileRel(
      repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
      }),
    );
    const m0 = commitAll(repo, 'M0');

    // Trunk edits bottom line (line6 -> Y)
    git(repo, ['checkout', '-q', '-b', 'port/main', m0]);
    writeFileRel(repo, 'src/shared.ts', baseLines.replace('line6 = b', 'line6 = Y'));
    commitAll(repo, 'trunk edit bottom');

    // Main edits top line (line1 -> X)
    git(repo, ['checkout', '-q', 'main']);
    writeFileRel(repo, 'src/shared.ts', baseLines.replace('line1 = a', 'line1 = X'));
    commitAll(repo, 'main edit top');

    // 3a: Copying trunk whole blob onto main drops main's top edit -> PORT_SLICE_BLOB_REVERT (unsynced_trunk_overwrite)
    git(repo, ['checkout', '-q', '-b', 'pr/whole-blob-copy', 'main']);
    git(repo, ['checkout', 'port/main', '--', 'src/shared.ts']);
    commitAll(repo, 'copy trunk blob onto main');
    const bad = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: repo, stateRoot });
    expect(bad.status).toBe(1);
    expect(bad.json().error.code).toBe('PORT_SLICE_BLOB_REVERT');
    expect(bad.json().result.blob_reverts[0].kind).toBe('unsynced_trunk_overwrite');

    // 3b: Proper 3-way merged file preserving BOTH X and Y -> PASS
    git(repo, ['checkout', '-q', '-b', 'pr/clean-3way', 'main']);
    writeFileRel(repo, 'src/shared.ts', baseLines.replace('line1 = a', 'line1 = X').replace('line6 = b', 'line6 = Y'));
    commitAll(repo, 'proper 3-way merge');
    const good = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: repo, stateRoot });
    expect(good.status).toBe(0);
    expect(good.json().result.blob_reverts).toEqual([]);

    // 3c & 3d: Cherry-picked hotfix / sequential final file_part: base already has part1 (top=X), trunk has top=X + bottom=Y, head === trunk -> PASS
    const rSub = initRepo();
    writeFileRel(rSub.repo, 'src/parted.ts', baseLines);
    writeFileRel(
      rSub.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
      }),
    );
    const subM0 = commitAll(rSub.repo, 'M0');
    git(rSub.repo, ['checkout', '-q', '-b', 'port/main', subM0]);
    writeFileRel(rSub.repo, 'src/parted.ts', baseLines.replace('line1 = a', 'line1 = X').replace('line6 = b', 'line6 = Y'));
    commitAll(rSub.repo, 'trunk has part1 + part2');
    git(rSub.repo, ['checkout', '-q', 'main']);
    writeFileRel(rSub.repo, 'src/parted.ts', baseLines.replace('line1 = a', 'line1 = X'));
    commitAll(rSub.repo, 'part1 or cherry-pick landed on main');
    git(rSub.repo, ['checkout', '-q', '-b', 'pr/final-part', 'main']);
    writeFileRel(rSub.repo, 'src/parted.ts', baseLines.replace('line1 = a', 'line1 = X').replace('line6 = b', 'line6 = Y'));
    commitAll(rSub.repo, 'final part lands (head === trunk)');
    const subRes = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--json'], {
      cwd: rSub.repo,
      stateRoot: rSub.stateRoot,
    });
    expect(subRes.status).toBe(0);
    expect(subRes.json().result.blob_reverts).toEqual([]);

    // 3e: Historical coincidence (a,b)->(X,Y)->(X,b) on base merged with (a,Y) on trunk yielding (X,Y) -> clean 3-way replay exemption PASS
    const rCoin = initRepo();
    writeFileRel(rCoin.repo, 'src/coin.ts', baseLines);
    writeFileRel(
      rCoin.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
      }),
    );
    const cM0 = commitAll(rCoin.repo, 'M0 (a,b)');
    git(rCoin.repo, ['checkout', '-q', '-b', 'port/main', cM0]);
    writeFileRel(rCoin.repo, 'src/coin.ts', baseLines.replace('line6 = b', 'line6 = Y'));
    commitAll(rCoin.repo, 'trunk (a,Y)');
    git(rCoin.repo, ['checkout', '-q', 'main']);
    writeFileRel(rCoin.repo, 'src/coin.ts', baseLines.replace('line1 = a', 'line1 = X').replace('line6 = b', 'line6 = Y'));
    commitAll(rCoin.repo, 'base temporarily (X,Y)');
    writeFileRel(rCoin.repo, 'src/coin.ts', baseLines.replace('line1 = a', 'line1 = X'));
    commitAll(rCoin.repo, 'base reverted Y -> (X,b)');
    git(rCoin.repo, ['checkout', '-q', '-b', 'pr/coincidence', 'main']);
    writeFileRel(rCoin.repo, 'src/coin.ts', baseLines.replace('line1 = a', 'line1 = X').replace('line6 = b', 'line6 = Y'));
    commitAll(rCoin.repo, 'clean 3-way merge produces (X,Y)');
    const coinRes = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--json'], {
      cwd: rCoin.repo,
      stateRoot: rCoin.stateRoot,
    });
    expect(coinRes.status).toBe(0);
    expect(coinRes.json().result.blob_reverts).toEqual([]);
  }, 30_000);

  test('4. stale-base non-explosion: untouched concurrent base edits/additions cause zero phantom reverts or deletions', () => {
    const { repo, stateRoot } = initRepo();
    writeFileRel(repo, 'src/a.ts', 'export const a = 1;\n');
    writeFileRel(repo, 'src/untouched.ts', 'export const u = 1;\n');
    writeFileRel(
      repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'], test_globs: ['tests/**/*.test.ts'] },
      }),
    );
    const m0 = commitAll(repo, 'base M0');
    git(repo, ['checkout', '-q', '-b', 'pr/behind', m0]);
    writeFileRel(repo, 'src/a.ts', 'export const a = 2;\n');
    commitAll(repo, 'pr edits src/a.ts only');

    // Main advances with edits and new files + tests untouched by PR
    git(repo, ['checkout', '-q', 'main']);
    writeFileRel(repo, 'src/untouched.ts', 'export const u = 2;\n');
    writeFileRel(repo, 'src/new_on_main.ts', 'export const n = 1;\n');
    writeFileRel(repo, 'tests/new_on_main.test.ts', 'export const nt = 1;\n');
    commitAll(repo, 'main advances independently');

    // Default A1 fails closed with PORT_BASE_STALE (behind_base === 1)
    const staleFail = runPort(['check-slice', '--base', 'main', '--head', 'pr/behind', '--json'], { cwd: repo, stateRoot });
    expect(staleFail.status).toBe(1);
    expect(staleFail.json().error.code).toBe('PORT_BASE_STALE');
    expect(staleFail.json().result.behind_base).toBe(1);
    expect(staleFail.json().result.blob_reverts).toEqual([]);
    expect(staleFail.json().result.unexplained_deletions).toEqual([]);

    // With local --allow-stale-base: exits 0 with zero phantom reverts/deletions
    const staleOk = runPort(['check-slice', '--base', 'main', '--head', 'pr/behind', '--allow-stale-base', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(staleOk.status).toBe(0);
    expect(staleOk.json().result.behind_base).toBe(1);
    expect(staleOk.json().result.blob_reverts).toEqual([]);
    expect(staleOk.json().result.unexplained_deletions).toEqual([]);

    // --allow-stale-base is refused under --ci
    const ciRefused = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'pr/behind', '--allow-stale-base', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(ciRefused.status).toBe(2);
    expect(ciRefused.json().error.code).toBe('PORT_USAGE');
  }, 30_000);

  test('5. always-3-way cut_commands + gstack-port cut: 3-way merge, mode preservation, file_parts, conflict, predecessor, --onto, tampered plan', () => {
    const { repo, stateRoot, root } = initRepo();
    const sharedBase = [
      'export const TOP = 1;',
      '// pad 1',
      '// pad 2',
      '// pad 3',
      '// pad 4',
      'export const MID = 2;',
      '// pad 5',
      '// pad 6',
      '// pad 7',
      '// pad 8',
      'export const BOT = 3;',
      '',
    ].join('\n');
    writeFileRel(repo, 'src/shared.ts', sharedBase);
    writeFileRel(repo, 'src/run.sh', '#!/bin/sh\necho v1\n', 0o644);
    writeFileRel(repo, 'src/dropme.ts', 'export const drop = 1;\n');
    writeFileRel(
      repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
        limits: { cap_source_lines: 6 },
        commands: { verify_cmd: { argv: [BUN, '-e', 'process.exit(0)'] }, verify_skips_tests: true },
      }),
    );
    const m0 = commitAll(repo, 'base M0');

    // Trunk (base is ancestor of trunk at plan time!) modifies shared.ts (BOT -> 30) & deletes dropme.ts & edits run.sh
    git(repo, ['checkout', '-q', '-b', 'port/main', m0]);
    writeFileRel(repo, 'src/shared.ts', sharedBase.replace('export const BOT = 3;', 'export const BOT = 30;'));
    writeFileRel(repo, 'src/run.sh', '#!/bin/sh\necho v1\necho slice\n', 0o644);
    git(repo, ['rm', '-q', 'src/dropme.ts']);
    const trunkSha = commitAll(repo, 'trunk edits');

    // 5a: plan when base is ancestor of trunk STILL emits always-3-way cut_commands (never git restore!)
    git(repo, ['checkout', '-q', 'main']);
    const planPath = path.join(root, 'plan.json');
    const planRes = runPort(['plan', '--base', 'main', '--trunk', 'port/main', '--verify', '--allow-repo-commands', '--write', planPath, '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(planRes.status).toBe(0);
    const planObj = planRes.json().result;
    expect(planObj.base_is_ancestor_of_trunk).toBe(true);
    for (const s of planObj.slices) {
      for (const cmd of s.cut_commands) {
        expect(cmd).not.toContain('git restore');
        if (!cmd.startsWith('#')) {
          expect(cmd.startsWith('git --literal-pathspecs ')).toBe(true);
          expect(cmd).toContain('--full-index');
          expect(cmd).toContain('git apply --3way');
          expect(cmd).toContain(trunkSha);
        }
      }
    }

    // Now advance main AFTER planning: non-overlapping edit on shared.ts (TOP -> 10), chmod +x on run.sh, and delete dropme.ts already on main!
    writeFileRel(repo, 'src/shared.ts', sharedBase.replace('export const TOP = 1;', 'export const TOP = 10;'));
    fs.chmodSync(path.join(repo, 'src/run.sh'), 0o755);
    git(repo, ['rm', '-q', 'src/dropme.ts']);
    const liveBase = commitAll(repo, 'main advances with non-overlapping edit, chmod +x, and already-deleted file');

    // 5b & 5c: gstack-port cut preserves base TOP=10, chmod +x (100755), slice BOT=30, and resolves double-delete cleanly
    const sliceId = planObj.slices[0].id;
    const dryRes = runPort(['cut', '--plan', planPath, '--slice', sliceId, '--branch', 'cut/dry', '--dry-run', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(dryRes.status).toBe(0);
    expect(dryRes.json().result.ref_state).toBe('dry_run');
    expect(dryRes.json().result.behind_base).toBe(0);
    expect(spawnSync('git', ['rev-parse', '--verify', 'refs/heads/cut/dry'], { cwd: repo, timeout: 10_000 }).status).not.toBe(0);

    const cutRes = runPort(['cut', '--plan', planPath, '--slice', sliceId, '--branch', 'cut/slice-1', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(cutRes.status).toBe(0);
    const cutJson = cutRes.json().result;
    expect(cutJson.ref_state).toBe('updated');
    expect(cutJson.behind_base).toBe(0);
    expect(cutJson.base_sha).toBe(liveBase);
    const mergedShared = git(repo, ['show', 'cut/slice-1:src/shared.ts']);
    expect(mergedShared).toContain('export const TOP = 10;');
    expect(mergedShared).toContain('export const BOT = 30;');
    const runMode = git(repo, ['ls-tree', 'cut/slice-1', '--', 'src/run.sh']).split(/\s+/)[0];
    expect(runMode).toBe('100755');
    expect(git(repo, ['show', 'cut/slice-1:src/run.sh'])).toContain('echo slice');
    expect(git(repo, ['ls-tree', 'cut/slice-1', '--', 'src/dropme.ts'])).toBe('');

    // Refuses overwriting existing branch without --force, and refuses updating checked-out branch
    const existsRes = runPort(['cut', '--plan', planPath, '--slice', sliceId, '--branch', 'cut/slice-1', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(existsRes.status).toBe(2);
    expect(existsRes.json().error.code).toBe('PORT_USAGE');
    const checkedOutRes = runPort(['cut', '--plan', planPath, '--slice', sliceId, '--branch', 'main', '--force', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(checkedOutRes.status).toBe(2);
    expect(checkedOutRes.json().error.code).toBe('PORT_TRUNK_CHECKED_OUT');

    // 5d: Overlapping edit on liveBase -> PORT_CUT_CONFLICT (exit 1), zero refs mutated
    writeFileRel(repo, 'src/shared.ts', sharedBase.replace('export const TOP = 1;', 'export const TOP = 10;').replace('export const BOT = 3;', 'export const BOT = 999;'));
    commitAll(repo, 'main overlapping conflict on BOT');
    const confRes = runPort(['cut', '--plan', planPath, '--slice', sliceId, '--branch', 'cut/conflict', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(confRes.status).toBe(1);
    expect(confRes.json().error.code).toBe('PORT_CUT_CONFLICT');
    expect(confRes.json().result.conflicts).toContain('src/shared.ts');
    expect(spawnSync('git', ['rev-parse', '--verify', 'refs/heads/cut/conflict'], { cwd: repo, timeout: 10_000 }).status).not.toBe(0);

    // 5e: Predecessor unlanded & --onto checks (multi-slice with split file_parts)
    const r2 = initRepo();
    const pad = Array.from({ length: 8 }, (_, i) => `// pad line ${i}`).join('\n');
    const multiBase = [
      'export function alpha() { return 1; }',
      pad,
      'export function middle() { return 2; }',
      pad,
      'export function omega() { return 3; }',
      '',
    ].join('\n');
    writeFileRel(r2.repo, 'src/multi.ts', multiBase);
    writeFileRel(
      r2.repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
        limits: { cap_source_lines: 3 },
        commands: {
          edges_cmd: { argv: [BUN, '-e', 'process.exit(0)'] },
          verify_cmd: { argv: [BUN, '-e', 'process.exit(0)'] },
          verify_skips_tests: true,
        },
      }),
    );
    const r2m0 = commitAll(r2.repo, 'base');
    git(r2.repo, ['checkout', '-q', '-b', 'port/main', r2m0]);
    writeFileRel(
      r2.repo,
      'src/multi.ts',
      multiBase
        .replace('export function alpha() { return 1; }', 'export function alpha() { return 10; }')
        .replace('export function omega() { return 3; }', 'export function omega() { return 30; }'),
    );
    commitAll(r2.repo, 'trunk splits src/multi.ts into 2 parts');
    git(r2.repo, ['checkout', '-q', 'main']);

    const plan2Path = path.join(r2.root, 'plan2.json');
    const p2 = runPort(['plan', '--base', 'main', '--trunk', 'port/main', '--verify', '--allow-repo-commands', '--write', plan2Path, '--json'], {
      cwd: r2.repo,
      stateRoot: r2.stateRoot,
    });
    expect(p2.status).toBe(0);
    const p2Slices = p2.json().result.slices;
    expect(p2Slices.length).toBe(2);
    expect(p2Slices[0].file_parts?.length).toBe(1);
    expect(p2Slices[1].file_parts?.length).toBe(1);
    const s1Id = p2Slices[0].id;
    const s2Id = p2Slices[1].id;

    // Cutting slice-02 (part 2) before slice-01 (part 1) lands fails closed with PORT_CUT_PREDECESSOR_UNLANDED
    const unlandedRes = runPort(['cut', '--plan', plan2Path, '--slice', s2Id, '--branch', 'cut/s2', '--json'], {
      cwd: r2.repo,
      stateRoot: r2.stateRoot,
    });
    expect(unlandedRes.status).toBe(1);
    expect(unlandedRes.json().error.code).toBe('PORT_CUT_PREDECESSOR_UNLANDED');
    expect(unlandedRes.json().result.unlanded_predecessors.map((u: any) => u.slice_id)).toContain(s1Id);

    // Cut slice-01 onto main, then cut slice-02 --onto cut/s1 -> PASSES and combines both parts
    const c1 = runPort(['cut', '--plan', plan2Path, '--slice', s1Id, '--branch', 'cut/s1', '--json'], {
      cwd: r2.repo,
      stateRoot: r2.stateRoot,
    });
    expect(c1.status).toBe(0);
    const c2Onto = runPort(['cut', '--plan', plan2Path, '--slice', s2Id, '--onto', 'cut/s1', '--branch', 'cut/s2', '--json'], {
      cwd: r2.repo,
      stateRoot: r2.stateRoot,
    });
    expect(c2Onto.status).toBe(0);
    expect(c2Onto.json().result.behind_base).toBe(0);
    const combinedMulti = git(r2.repo, ['show', 'cut/s2:src/multi.ts']);
    expect(combinedMulti).toContain('return 10;');
    expect(combinedMulti).toContain('return 30;');

    // Land slice-01 onto main PLUS an unrelated middle() edit on main -> cutting slice-02 onto live main preserves ALL three!
    git(r2.repo, ['merge', '-q', '--ff-only', 'cut/s1']);
    writeFileRel(
      r2.repo,
      'src/multi.ts',
      git(r2.repo, ['show', 'HEAD:src/multi.ts']).replace('export function middle() { return 2; }', 'export function middle() { return 200; }') + '\n',
    );
    commitAll(r2.repo, 'main hotfix on middle() after part 1 landed');
    const c2Live = runPort(['cut', '--plan', plan2Path, '--slice', s2Id, '--branch', 'cut/s2-live', '--json'], {
      cwd: r2.repo,
      stateRoot: r2.stateRoot,
    });
    expect(c2Live.status).toBe(0);
    const liveMulti = git(r2.repo, ['show', 'cut/s2-live:src/multi.ts']);
    expect(liveMulti).toContain('return 10;');
    expect(liveMulti).toContain('return 200;');
    expect(liveMulti).toContain('return 30;');

    // Advance main so cut/s1 is now behind liveBase -> cut --onto cut/s1 fails closed PORT_BASE_STALE
    writeFileRel(r2.repo, 'README.md', 'advance main\n');
    commitAll(r2.repo, 'advance main');
    const staleOnto = runPort(['cut', '--plan', plan2Path, '--slice', s2Id, '--onto', 'cut/s1', '--branch', 'cut/s2-stale', '--json'], {
      cwd: r2.repo,
      stateRoot: r2.stateRoot,
    });
    expect(staleOnto.status).toBe(1);
    expect(staleOnto.json().error.code).toBe('PORT_BASE_STALE');

    // 5f: Tampered plan.json (forged ready_to_cut: true on unverified slice) fails closed via loadSavedPlan
    const tamperedPath = path.join(r2.root, 'tampered.json');
    const tampered = JSON.parse(fs.readFileSync(plan2Path, 'utf8'));
    tampered.slices[0].verification = 'unverified';
    tampered.slices[0].ready_to_cut = true;
    fs.writeFileSync(tamperedPath, JSON.stringify(tampered, null, 2));
    const tampRes = runPort(['cut', '--plan', tamperedPath, '--slice', s1Id, '--branch', 'cut/forged', '--json'], {
      cwd: r2.repo,
      stateRoot: r2.stateRoot,
    });
    expect(tampRes.status).toBe(1);
    expect(tampRes.json().error.code).toBe('PORT_SLICE_VERIFY_FAILED');

    // 5g: Cut self-check failure renders cleanly in text mode (no TypeError crash) and preserves exact-path trunk trailers
    const r3 = initRepo();
    writeFileRel(r3.repo, 'src/keep.ts', 'export const keep = 1;\n');
    writeFileRel(r3.repo, 'tests/legacy.test.ts', 'export const legacy = 1;\n');
    writeFileRel(r3.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/trunk',
      paths: { port_paths: ['src/**', 'tests/**'], test_globs: ['tests/**/*.test.ts'] },
      commands: { verify_cmd: { argv: ['true'] }, verify_skips_tests: true },
    }, null, 2));
    commitAll(r3.repo, 'base with legacy test');

    git(r3.repo, ['checkout', '-q', '-b', 'port/trunk']);
    git(r3.repo, ['rm', '-q', 'tests/legacy.test.ts']);
    writeFileRel(r3.repo, 'src/keep.ts', 'export const keep = 2;\n');
    commitAll(r3.repo, 'delete legacy test without trailer');
    git(r3.repo, ['checkout', '-q', 'main']);

    const plan3Path = path.join(r3.root, 'plan3.json');
    const p3 = runPort(['plan', '--base', 'main', '--verify', '--allow-repo-commands', '--write', plan3Path, '--json'], {
      cwd: r3.repo,
      stateRoot: r3.stateRoot,
    });
    expect(p3.status).toBe(0);
    const s3Id = p3.json().result.slices.find((s: any) => s.deleted_files.includes('tests/legacy.test.ts')).id;

    // Text mode (no --json) must fail cleanly with PORT_SLICE_UNEXPLAINED_DELETE, not throw a TypeError
    const cutTextFail = runPort(['cut', '--plan', plan3Path, '--slice', s3Id, '--branch', 'cut/del-fail'], {
      cwd: r3.repo,
      stateRoot: r3.stateRoot,
    });
    expect(cutTextFail.status).toBe(1);
    expect(cutTextFail.stdout).toContain('Port Cut (unchanged):');
    expect(cutTextFail.stdout).toContain('unexplained-delete:test_deleted');
    expect(cutTextFail.stdout).toContain('PORT: cmd=cut status=error code=PORT_SLICE_UNEXPLAINED_DELETE exit=1');
    expect(cutTextFail.stderr).not.toContain('TypeError');

    // Add exact-path Port-Delete-Reason trailer (plus an unrelated path trailer) on trunk -> cut preserves ONLY slice's trailer
    git(r3.repo, ['checkout', '-q', 'port/trunk']);
    git(r3.repo, [
      'commit', '--amend', '-q', '-m',
      'delete legacy test with trailer\n\nPort-Delete-Reason: tests/legacy.test.ts -- replaced by consolidated cut guard suite\nPort-Delete-Reason: tests/unrelated.test.ts -- unrelated path should not be carried',
    ]);
    git(r3.repo, ['checkout', '-q', 'main']);
    const plan3OkPath = path.join(r3.root, 'plan3-ok.json');
    const p3Ok = runPort(['plan', '--base', 'main', '--verify', '--allow-repo-commands', '--write', plan3OkPath, '--json'], {
      cwd: r3.repo,
      stateRoot: r3.stateRoot,
    });
    expect(p3Ok.status).toBe(0);
    const s3OkId = p3Ok.json().result.slices.find((s: any) => s.deleted_files.includes('tests/legacy.test.ts')).id;
    const cutOkWithTrailer = runPort(['cut', '--plan', plan3OkPath, '--slice', s3OkId, '--branch', 'cut/del-ok', '--json'], {
      cwd: r3.repo,
      stateRoot: r3.stateRoot,
    });
    expect(cutOkWithTrailer.status).toBe(0);
    const cutMsg = git(r3.repo, ['log', '-1', '--format=%B', 'cut/del-ok']);
    expect(cutMsg).toContain('Port-Delete-Reason: tests/legacy.test.ts -- replaced by consolidated cut guard suite');
    expect(cutMsg).not.toContain('tests/unrelated.test.ts');
  }, 60_000);

  test('6. pre-config fail-closed fetch, fresh remote pinning over stale local main, and merge_group raw SHA', () => {
    const { repo, stateRoot, root } = initRepo();
    const bare = path.join(root, 'origin.git');
    git(root, ['init', '-q', '--bare', '-b', 'main', bare]);

    writeFileRel(repo, 'src/app.ts', 'export const app = 1;\n');
    writeFileRel(
      repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: { port_paths: ['src/**'] },
        limits: { cap_source_lines: 50 },
        commands: { verify_cmd: { argv: [BUN, '-e', 'process.exit(0)'] }, verify_skips_tests: true },
      }),
    );
    const m0 = commitAll(repo, 'base M0');
    git(repo, ['remote', 'add', 'origin', bare]);
    git(repo, ['push', '-q', 'origin', 'main']);

    // Create trunk & verified plan at M0
    git(repo, ['checkout', '-q', '-b', 'port/main', m0]);
    writeFileRel(repo, 'src/slice.ts', 'export const slice = 1;\n');
    commitAll(repo, 'trunk slice');
    git(repo, ['checkout', '-q', 'main']);
    const planPath = path.join(root, 'plan.json');
    const pRes = runPort(['plan', '--base', 'main', '--trunk', 'port/main', '--verify', '--allow-repo-commands', '--write', planPath, '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(pRes.status).toBe(0);

    // Push a newer commit to bare origin from a second clone, leaving local main STALE!
    const clone2 = path.join(root, 'clone2');
    git(root, ['clone', '-q', bare, clone2]);
    writeFileRel(clone2, 'src/remote_only.ts', 'export const fromRemote = true;\n');
    const freshRemoteSha = commitAll(clone2, 'advance origin/main remotely');
    git(clone2, ['push', '-q', 'origin', 'main']);

    // 6b: cut --base main fetches origin/main and pins freshRemoteSha (NOT stale local main m0!)
    const cutFresh = runPort(['cut', '--plan', planPath, '--slice', 'slice-01', '--base', 'main', '--branch', 'cut/fresh', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(cutFresh.status).toBe(0);
    expect(cutFresh.json().result.base_sha).toBe(freshRemoteSha);
    expect(git(repo, ['show', 'cut/fresh:src/remote_only.ts'])).toContain('fromRemote = true');

    // 6c: merge_group raw 40-char SHA --base <sha> --override-base accepted without remote fetch (even with broken origin)
    git(repo, ['remote', 'set-url', 'origin', path.join(root, 'missing-remote.git')]);
    const mgRes = runPort(
      ['check-slice', '--ci', '--base', freshRemoteSha, '--override-base', '--head', 'cut/fresh', '--fetch', '--json'],
      { cwd: repo, stateRoot, env: { GITHUB_EVENT_NAME: 'merge_group' } },
    );
    expect(mgRes.status).toBe(0);
    expect(mgRes.json().result.behind_base).toBe(0);

    // 6a: Broken/unreachable remote -> fails closed PORT_BASE_FETCH_FAILED (exit 3) before loadPortConfig
    const brokenCut = runPort(['cut', '--plan', planPath, '--slice', 'slice-01', '--base', 'main', '--branch', 'cut/fail', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(brokenCut.status).toBe(3);
    expect(brokenCut.json().error.code).toBe('PORT_BASE_FETCH_FAILED');

    const brokenCheck = runPort(['check-slice', '--base', 'main', '--head', 'cut/fresh', '--fetch', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(brokenCheck.status).toBe(3);
    expect(brokenCheck.json().error.code).toBe('PORT_BASE_FETCH_FAILED');

    // Local --no-fetch skips remote fetch, while --ci --no-fetch is refused
    const ciNoFetch = runPort(['cut', '--ci', '--no-fetch', '--plan', planPath, '--slice', 'slice-01', '--json'], {
      cwd: repo,
      stateRoot,
    });
    expect(ciNoFetch.status).toBe(2);
    expect(ciNoFetch.json().error.code).toBe('PORT_USAGE');
  }, 30_000);

  test('7. test/guard deletions (D/R*/T), co-retirement precedence, spoofed vs literal trailers, plan unlisted delete, B1 CI trust boundary, and templates', () => {
    const { repo, stateRoot, root } = initRepo();
    writeFileRel(repo, 'src/keep.ts', 'export const keep = 1;\n');
    writeFileRel(repo, 'src/old.ts', 'export const old = 1;\n');
    writeFileRel(repo, 'tests/keep.test.ts', 'import { keep } from "../src/keep";\nexport const tk = keep;\n');
    writeFileRel(repo, 'tests/old.test.ts', 'import { old } from "../src/old";\nexport const to = old;\n');
    writeFileRel(repo, 'routes/[id].test.ts', 'export const bracketTest = 1;\n');
    writeFileRel(repo, '.github/workflows/ci.yml', 'name: CI\n');
    writeFileRel(repo, 'CODEOWNERS', '* @maintainers\n');
    writeFileRel(repo, 'policy/custom-guard.yml', 'strict: true\n');
    writeFileRel(
      repo,
      '.gstack/port.json',
      JSON.stringify({
        schema_version: 1,
        base_branch: 'main',
        trunk_branch: 'port/main',
        paths: {
          port_paths: ['src/**'],
          test_globs: ['tests/**/*.test.ts', 'routes/**/*.test.ts'],
          guard_globs: ['policy/**'],
        },
        guards: { accept_revert_label: 'port-accept-revert' },
      }),
    );
    const baseRoot = commitAll(repo, 'base root');
    git(repo, ['branch', 'port/main', baseRoot]);

    // 7a: Delete guard file without trailer -> PORT_SLICE_UNEXPLAINED_DELETE
    git(repo, ['checkout', '-q', '-b', 'del-guard', 'main']);
    git(repo, ['rm', '-q', 'policy/custom-guard.yml']);
    commitAll(repo, 'drop custom guard');
    const delGuard = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: repo, stateRoot });
    expect(delGuard.status).toBe(1);
    expect(delGuard.json().error.code).toBe('PORT_SLICE_UNEXPLAINED_DELETE');
    expect(delGuard.json().result.unexplained_deletions[0].kind).toBe('guard_deleted');

    // 7a: Rename test out of test_globs (R*) -> PORT_SLICE_UNEXPLAINED_DELETE
    git(repo, ['checkout', '-q', '-b', 'ren-test-out', 'main']);
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    git(repo, ['mv', 'tests/keep.test.ts', 'docs/keep.txt']);
    commitAll(repo, 'rename test out of coverage');
    const renOut = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: repo, stateRoot });
    expect(renOut.status).toBe(1);
    expect(renOut.json().error.code).toBe('PORT_SLICE_UNEXPLAINED_DELETE');
    expect(renOut.json().result.unexplained_deletions[0].kind).toBe('renamed_out');

    // 7a: Type-change regular test/guard file -> symlink (T) -> PORT_SLICE_UNEXPLAINED_DELETE
    git(repo, ['checkout', '-q', '-b', 'type-symlink', 'main']);
    fs.rmSync(path.join(repo, 'CODEOWNERS'));
    fs.symlinkSync('README.md', path.join(repo, 'CODEOWNERS'));
    commitAll(repo, 'replace CODEOWNERS with symlink');
    const typeChg = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: repo, stateRoot });
    expect(typeChg.status).toBe(1);
    expect(typeChg.json().error.code).toBe('PORT_SLICE_UNEXPLAINED_DELETE');
    expect(typeChg.json().result.unexplained_deletions[0].kind).toBe('type_changed');

    // 7b: Dead-source co-retirement unchanged since floor -> exits 0
    git(repo, ['checkout', '-q', '-b', 'co-retire-ok', 'main']);
    git(repo, ['rm', '-q', 'src/old.ts', 'tests/old.test.ts']);
    commitAll(repo, 'retire old.ts and old.test.ts together');
    const coRetireOk = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: repo, stateRoot });
    expect(coRetireOk.status).toBe(0);

    // 7c/7d/7e: Spoofed body prose ignored, wildcard trailer inert, literal bracketed path trailer accepted
    git(repo, ['checkout', '-q', '-b', 'trailer-checks', 'main']);
    git(repo, ['rm', '-q', 'routes/[id].test.ts']);
    commitAll(
      repo,
      'remove bracket test\n\nPort-Delete-Reason: routes/[id].test.ts -- spoofed inside body prose\n\nTrailing paragraph breaks trailer block.\n\nPort-Delete-Reason: routes/* -- wildcard must stay inert',
    );
    const spoofFail = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: repo, stateRoot });
    expect(spoofFail.status).toBe(1);
    expect(spoofFail.json().error.code).toBe('PORT_SLICE_UNEXPLAINED_DELETE');

    git(repo, ['commit', '--amend', '-q', '-m', 'remove bracket test\n\nPort-Delete-Reason: routes/[id].test.ts -- replaced by parameterized route integration suite']);
    const literalOk = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: repo, stateRoot });
    expect(literalOk.status).toBe(0);
    expect(literalOk.json().result.acknowledged_deletions).toEqual([
      {
        path: 'routes/[id].test.ts',
        reason: 'replaced by parameterized route integration suite',
        kind: 'delete',
        accepted_by: 'trailer:Port-Delete-Reason',
      },
    ]);

    // 7f: --plan + --slice catches deletion outside slice.deleted_files
    const miniPlan = path.join(root, 'mini-plan.json');
    fs.writeFileSync(
      miniPlan,
      JSON.stringify({
        plan_status: 'draft',
        merge_base: git(repo, ['rev-parse', 'main']),
        trunk_sha: git(repo, ['rev-parse', 'main']),
        cap_source_lines: 5000,
        slices: [{ id: 'slice-01', files: ['src/keep.ts'], deleted_files: [] }],
      }),
    );
    const unlistedRes = runPort(
      ['check-slice', '--base', 'main', '--head', 'co-retire-ok', '--plan', miniPlan, '--slice', 'slice-01', '--json'],
      { cwd: repo, stateRoot },
    );
    expect(unlistedRes.status).toBe(1);
    expect(unlistedRes.json().error.code).toBe('PORT_SLICE_UNEXPLAINED_DELETE');
    expect(unlistedRes.json().result.unexplained_deletions.some((u: any) => u.kind === 'unlisted_plan_deletion')).toBe(true);

    // 7b Priority 1 + 7g B1 trust boundary: base modifies old.test.ts -> co-retirement now fails PORT_SLICE_BLOB_REVERT!
    git(repo, ['checkout', '-q', 'main']);
    writeFileRel(repo, 'tests/old.test.ts', 'import { old } from "../src/old";\nexport const to = old + 1;\n');
    const baseModified = commitAll(repo, 'base updates old.test.ts');

    git(repo, ['checkout', '-q', '-b', 'co-retire-after-base-mod', baseModified]);
    git(repo, ['rm', '-q', 'src/old.ts', 'tests/old.test.ts']);
    commitAll(repo, 'co-retire after base edit\n\nPort-Revert-Reason: tests/old.test.ts -- intentional retirement after base hotfix');

    // Local mode: Port-Revert-Reason alone clears it
    const localRevOk = runPort(['check-slice', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: repo, stateRoot });
    expect(localRevOk.status).toBe(0);
    expect(localRevOk.json().result.acknowledged_reverts.map((a: any) => a.path)).toEqual(['tests/old.test.ts']);

    // CI mode: Port-Revert-Reason alone without label -> FAILS CLOSED
    const ciRevNoLabel = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: repo, stateRoot });
    expect(ciRevNoLabel.status).toBe(1);
    expect(ciRevNoLabel.json().error.code).toBe('PORT_SLICE_BLOB_REVERT');

    // CI mode: Port-Revert-Reason + matching --label -> PASSES
    const ciRevWithLabel = runPort(
      ['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--label', 'port-accept-revert', '--json'],
      { cwd: repo, stateRoot },
    );
    expect(ciRevWithLabel.status).toBe(0);
    expect(ciRevWithLabel.json().result.acknowledged_reverts[0].accepted_by).toBe('trailer:Port-Revert-Reason+label:port-accept-revert');

    // CI merge_group range-scoped --approved-label: approves labeled PR1 path while STILL refusing unlabeled PR2 revert in same queue!
    const pr1Sha = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['checkout', '-q', '-b', 'mg-two-prs', pr1Sha]);
    writeFileRel(repo, 'src/keep.ts', 'export const keep = 1;\n');
    // First advance main on keep.ts? No, keep.ts hasn't changed yet; revert tests/old.test.ts was PR1. Let's have PR2 delete another base-changed file!
    git(repo, ['checkout', '-q', 'main']);
    writeFileRel(repo, 'src/keep.ts', 'export const keep = 2;\n');
    const base2 = commitAll(repo, 'base edits src/keep.ts');
    git(repo, ['checkout', '-q', '-b', 'mg-pr1', base2]);
    git(repo, ['rm', '-q', 'src/old.ts', 'tests/old.test.ts']);
    const mgPr1Head = commitAll(repo, 'PR1 intentional delete\n\nPort-Revert-Reason: tests/old.test.ts -- maintainer-approved retirement');
    git(repo, ['checkout', '-q', '-b', 'mg-queue', mgPr1Head]);
    writeFileRel(repo, 'src/keep.ts', 'export const keep = 1;\n');
    const mgQueueHead = commitAll(repo, 'PR2 unlabeled revert\n\nPort-Revert-Reason: src/keep.ts -- unlabeled attempt in queue');

    // With --approved-label scoped only to PR1 (base2..mgPr1Head): PR1 alone passes, queue with PR2 fails on src/keep.ts!
    const mgPr1Only = runPort(
      ['check-slice', '--ci', '--base', base2, '--override-base', '--head', mgPr1Head, '--approved-label', `port-accept-revert=${base2}..${mgPr1Head}`, '--json'],
      { cwd: repo, stateRoot, env: { GITHUB_EVENT_NAME: 'merge_group' } },
    );
    expect(mgPr1Only.status).toBe(0);
    const mgQueueFail = runPort(
      ['check-slice', '--ci', '--base', base2, '--override-base', '--head', mgQueueHead, '--approved-label', `port-accept-revert=${base2}..${mgPr1Head}`, '--json'],
      { cwd: repo, stateRoot, env: { GITHUB_EVENT_NAME: 'merge_group' } },
    );
    expect(mgQueueFail.status).toBe(1);
    expect(mgQueueFail.json().error.code).toBe('PORT_SLICE_BLOB_REVERT');
    expect(mgQueueFail.json().result.blob_reverts.map((b: any) => b.path)).toEqual(['src/keep.ts']);
    expect(mgQueueFail.json().result.acknowledged_reverts.map((a: any) => a.path)).toEqual(['tests/old.test.ts']);

    // 7i: Anchored squash merge-queue --approved-label (<mb>..<prHead>@<squash>) approves matching blob, rejects mismatched blob, and revokes on later unlabeled edit
    git(repo, ['checkout', '-q', '-b', 'sq-pr', base2]);
    writeFileRel(repo, 'src/keep.ts', 'export const keep = 1;\n');
    const sqPrHead = commitAll(repo, 'PR reverts src/keep.ts\n\nPort-Revert-Reason: src/keep.ts -- intentional squash revert approved by maintainer');

    // Squash commit S matches sqPrHead's exact blob on src/keep.ts
    git(repo, ['checkout', '-q', '-b', 'sq-queue-ok', base2]);
    writeFileRel(repo, 'src/keep.ts', 'export const keep = 1;\n');
    const sqCommitOk = commitAll(repo, 'squash PR revert\n\nPort-Revert-Reason: src/keep.ts -- intentional squash revert approved by maintainer');
    const sqOkRes = runPort(
      ['check-slice', '--ci', '--base', base2, '--override-base', '--head', sqCommitOk, '--approved-label', `port-accept-revert=${base2}..${sqPrHead}@${sqCommitOk}`, '--json'],
      { cwd: repo, stateRoot, env: { GITHUB_EVENT_NAME: 'merge_group' } },
    );
    expect(sqOkRes.status).toBe(0);
    expect(sqOkRes.json().result.acknowledged_reverts.map((a: any) => a.path)).toEqual(['src/keep.ts']);

    // Later unlabeled queue commit T re-edits src/keep.ts (still reverting to older base blob) -> revokes anchor approval!
    writeFileRel(repo, 'src/keep.ts', 'export const keep = 0;\n');
    // Put a base ancestor blob on src/keep.ts? Keep revert to keep=1 after an intermediate change: T edits to keep=2 then reverts, OR test different blob at anchor S2!
    git(repo, ['checkout', '-q', '-b', 'sq-queue-revoked', sqCommitOk]);
    writeFileRel(repo, 'src/keep.ts', 'export const keep = 1; // re-edited\n');
    const sqMid = commitAll(repo, 'unlabeled intermediate edit on src/keep.ts');
    writeFileRel(repo, 'src/keep.ts', 'export const keep = 1;\n');
    const sqRevokedHead = commitAll(repo, 'unlabeled re-revert after edit\n\nPort-Revert-Reason: src/keep.ts -- unapproved second revert');
    expect(sqMid).toBeTruthy();
    const sqRevokedRes = runPort(
      ['check-slice', '--ci', '--base', base2, '--override-base', '--head', sqRevokedHead, '--approved-label', `port-accept-revert=${base2}..${sqPrHead}@${sqCommitOk}`, '--json'],
      { cwd: repo, stateRoot, env: { GITHUB_EVENT_NAME: 'merge_group' } },
    );
    expect(sqRevokedRes.status).toBe(1);
    expect(sqRevokedRes.json().error.code).toBe('PORT_SLICE_BLOB_REVERT');

    // Anchored squash commit whose blob differs from labeled PR fails closed!
    git(repo, ['checkout', '-q', '-b', 'sq-queue-mismatch', base2]);
    git(repo, ['rm', '-q', 'src/keep.ts']);
    const sqMismatch = commitAll(repo, 'mismatched squash deletes src/keep.ts\n\nPort-Revert-Reason: src/keep.ts -- mismatched blob');
    const sqMismatchRes = runPort(
      ['check-slice', '--ci', '--base', base2, '--override-base', '--head', sqMismatch, '--approved-label', `port-accept-revert=${base2}..${sqPrHead}@${sqMismatch}`, '--json'],
      { cwd: repo, stateRoot, env: { GITHUB_EVENT_NAME: 'merge_group' } },
    );
    expect(sqMismatchRes.status).toBe(1);
    expect(sqMismatchRes.json().error.code).toBe('PORT_SLICE_BLOB_REVERT');

    // 7h: Both slice CI templates carry pull-requests: read, labeled/unlabeled, trunk fetch, and --label/--approved-label
    for (const rel of ['port/templates/port-slice-pr.yml', 'port/templates/port-slice-pr-candidate.yml']) {
      const yml = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      expect(yml).toContain('pull-requests: read');
      expect(yml).toContain('labeled');
      expect(yml).toContain('unlabeled');
      expect(yml).toContain('trunk_branch');
      expect(yml).toContain('ls-remote --exit-code --heads');
      expect(yml).toContain('--label');
      expect(yml).toContain('--approved-label');
      expect(yml).toContain('persist-credentials: false');
      expect(yml).toContain('git merge-tree --write-tree --merge-base="$q_mb" "$parent" "$q_head"');
    }
  }, 30_000);

  test('8. CI deletion without concurrent base edits, rename-with-edits revert, @-branch fetch, exec predecessor mode, and cut error detail/dry-run identity', () => {
    // 8a: File edited 3 times on main BEFORE branch forked (synced trunk, behind=0, default null accept_revert_label) -> deleting passes CI!
    const { repo, stateRoot, root } = initRepo();
    writeFileRel(repo, 'src/old.ts', 'export const old = 1;\n');
    writeFileRel(repo, 'src/auth.ts', 'export const auth = "v0";\nexport const pad1 = 1;\nexport const pad2 = 2;\nexport const pad3 = 3;\nexport const pad4 = 4;\n');
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['src/**'] },
    }));
    commitAll(repo, 'initial');
    writeFileRel(repo, 'src/old.ts', 'export const old = 2;\n');
    commitAll(repo, 'base edit old 1');
    writeFileRel(repo, 'src/old.ts', 'export const old = 3;\n');
    commitAll(repo, 'base edit old 2');
    writeFileRel(repo, 'src/auth.ts', 'export const auth = "v1-fixed";\nexport const pad1 = 1;\nexport const pad2 = 2;\nexport const pad3 = 3;\nexport const pad4 = 4;\n');
    const tip = commitAll(repo, 'base fixes auth.ts');
    git(repo, ['branch', 'port/main', tip]);

    git(repo, ['checkout', '-q', '-b', 'legit-delete', tip]);
    git(repo, ['rm', '-q', 'src/old.ts']);
    commitAll(repo, 'retire src/old.ts');
    const delOk = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: repo, stateRoot });
    expect(delOk.status).toBe(0);
    expect(delOk.json().result.blob_reverts).toEqual([]);

    // 8b: Rename-with-edits (R* src/auth.ts -> src/auth_new.ts) carrying superseded v0 blob is CAUGHT!
    git(repo, ['checkout', '-q', '-b', 'rename-revert', tip]);
    git(repo, ['rm', '-q', 'src/auth.ts']);
    writeFileRel(repo, 'src/auth_new.ts', 'export const auth = "v0";\nexport const pad1 = 1;\nexport const pad2 = 2;\nexport const pad3 = 3;\nexport const pad4 = 4;\n');
    commitAll(repo, 'rename auth.ts with stale v0 content');
    const renFail = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: repo, stateRoot });
    expect(renFail.status).toBe(1);
    expect(renFail.json().error.code).toBe('PORT_SLICE_BLOB_REVERT');
    expect(renFail.json().result.blob_reverts[0].kind).toBe('superseded_base_blob');
    expect(renFail.json().result.blob_reverts[0].detail).toContain('via rename from src/auth.ts');

    // 8c: Remote branch containing '@' (release@2026) is fetched rather than skipped as rev-expression
    const bare = path.join(root, 'at-origin.git');
    git(root, ['init', '-q', '--bare', '-b', 'release@2026', bare]);
    const rAt = initRepo('release@2026');
    writeFileRel(rAt.repo, 'src/a.ts', 'export const a = 1;\n');
    writeFileRel(rAt.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'release@2026',
      trunk_branch: 'port/main',
      paths: { port_paths: ['src/**'] },
    }));
    const atBase = commitAll(rAt.repo, 'at base');
    git(rAt.repo, ['remote', 'add', 'origin', bare]);
    git(rAt.repo, ['push', '-q', '-u', 'origin', 'release@2026']);
    git(rAt.repo, ['branch', 'port/main', atBase]);
    // Advance remote release@2026 via a second clone so local origin/release@2026 is stale
    const rAt2 = path.join(root, 'at-clone2');
    git(root, ['clone', '-q', bare, rAt2]);
    writeFileRel(rAt2, 'README.md', 'remote advance on release@2026\n');
    const atRemoteNew = commitAll(rAt2, 'advance release@2026 on origin');
    git(rAt2, ['push', '-q', 'origin', 'release@2026']);

    git(rAt.repo, ['checkout', '-q', '-b', 'feat-at', atBase]);
    writeFileRel(rAt.repo, 'src/a.ts', 'export const a = 2;\n');
    commitAll(rAt.repo, 'feat edit');
    const atFetch = runPort(['check-slice', '--base', 'origin/release@2026', '--head', 'HEAD', '--fetch', '--json'], {
      cwd: rAt.repo,
      stateRoot: rAt.stateRoot,
    });
    expect(atFetch.status).toBe(1);
    expect(atFetch.json().error.code).toBe('PORT_BASE_STALE');
    expect(git(rAt.repo, ['rev-parse', 'origin/release@2026'])).toBe(atRemoteNew);
    expect(atFetch.json().result.behind_base).toBe(1);

    // 8d: Predecessor slice adding executable file (0755) is NOT considered landed if base has 0644
    const rExec = initRepo();
    writeFileRel(rExec.repo, 'src/base.ts', 'export const b = 1;\n');
    writeFileRel(rExec.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/trunk',
      paths: { port_paths: ['src/**'], test_globs: ['tests/**/*.test.ts'] },
      commands: { verify_cmd: { argv: ['true'] }, verify_skips_tests: true },
    }));
    const execMb = commitAll(rExec.repo, 'exec base');
    git(rExec.repo, ['checkout', '-q', '-b', 'port/trunk', execMb]);
    writeFileRel(rExec.repo, 'src/a/tool.sh', '#!/bin/sh\necho ok\n');
    fs.chmodSync(path.join(rExec.repo, 'src/a/tool.sh'), 0o755);
    writeFileRel(rExec.repo, 'src/b/use.ts', 'export const use = 1;\n');
    const execTrunk = commitAll(rExec.repo, 'add exec tool and consumer');
    git(rExec.repo, ['checkout', '-q', 'main']);
    const execPlanPath = path.join(rExec.root, 'exec-plan.json');
    fs.writeFileSync(execPlanPath, JSON.stringify({
      plan_status: 'verified',
      merge_base: execMb,
      trunk_sha: execTrunk,
      cap_source_lines: 5000,
      line_count_mode: 'changed',
      slices: [
        { id: 'slice-01', files: ['src/a/tool.sh'], deleted_files: [], depends_on_slices: [], verification: 'verified', ready_to_cut: true },
        { id: 'slice-02', files: ['src/b/use.ts'], deleted_files: [], depends_on_slices: ['slice-01'], verification: 'verified', ready_to_cut: true },
      ],
    }));
    // Put same bytes on main with mode 0644 (non-executable) -> slice-02 cut must fail PORT_CUT_PREDECESSOR_UNLANDED
    writeFileRel(rExec.repo, 'src/a/tool.sh', '#!/bin/sh\necho ok\n');
    fs.chmodSync(path.join(rExec.repo, 'src/a/tool.sh'), 0o644);
    commitAll(rExec.repo, 'land tool.sh without exec bit');
    const execCutFail = runPort(['cut', '--plan', execPlanPath, '--slice', 'slice-02', '--branch', 'cut/s2', '--allow-unverified', '--json'], {
      cwd: rExec.repo,
      stateRoot: rExec.stateRoot,
    });
    expect(execCutFail.status).toBe(1);
    expect(execCutFail.json().error.code).toBe('PORT_CUT_PREDECESSOR_UNLANDED');

    // Fix mode to 0755 on main -> dry-run cut succeeds EVEN WITH NO GIT IDENTITY configured!
    fs.chmodSync(path.join(rExec.repo, 'src/a/tool.sh'), 0o755);
    commitAll(rExec.repo, 'fix exec bit on tool.sh');
    const dryNoId = runPort(['cut', '--plan', execPlanPath, '--slice', 'slice-02', '--branch', 'cut/s2-dry', '--dry-run', '--allow-unverified', '--json'], {
      cwd: rExec.repo,
      stateRoot: rExec.stateRoot,
      env: {
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: undefined,
        GIT_AUTHOR_EMAIL: undefined,
        GIT_COMMITTER_NAME: undefined,
        GIT_COMMITTER_EMAIL: undefined,
      },
    });
    expect(dryNoId.status).toBe(0);
    expect(dryNoId.json().result.ref_state).toBe('dry_run');

    // 8e: Cut self-check PortError detail is not double-wrapped with summary
    const rWrap = initRepo();
    writeFileRel(rWrap.repo, 'tests/guard.test.ts', 'export const g = 1;\n');
    writeFileRel(rWrap.repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/trunk',
      paths: { port_paths: ['tests/**'], test_globs: ['tests/**/*.test.ts'] },
      commands: { verify_cmd: { argv: ['true'] }, verify_skips_tests: true },
    }));
    commitAll(rWrap.repo, 'wrap base');
    git(rWrap.repo, ['checkout', '-q', '-b', 'port/trunk']);
    git(rWrap.repo, ['rm', '-q', 'tests/guard.test.ts']);
    commitAll(rWrap.repo, 'drop guard test');
    git(rWrap.repo, ['checkout', '-q', 'main']);
    const wrapPlan = path.join(rWrap.root, 'wrap-plan.json');
    expect(runPort(['plan', '--base', 'main', '--verify', '--allow-repo-commands', '--write', wrapPlan, '--json'], { cwd: rWrap.repo, stateRoot: rWrap.stateRoot }).status).toBe(0);
    const wrapFail = runPort(['cut', '--plan', wrapPlan, '--slice', 'slice-01', '--branch', 'cut/wrap', '--json'], { cwd: rWrap.repo, stateRoot: rWrap.stateRoot });
    expect(wrapFail.status).toBe(1);
    expect(wrapFail.json().error.code).toBe('PORT_SLICE_UNEXPLAINED_DELETE');
    expect(wrapFail.json().error.detail).not.toContain(wrapFail.json().error.summary);
  }, 60_000);

  test('9. synced-trunk rollback blocked, --plan forwards merge_base, unknown depends_on_slices refused, T base-change caught, cut raw SHA refused, candidate parity step token-free', () => {
    const { repo, stateRoot, root } = initRepo();
    writeFileRel(repo, 'src/rollback.ts', 'export const v = 0;\n');
    writeFileRel(repo, 'src/retire.ts', 'export const r = 0;\n');
    writeFileRel(repo, 'src/sym.ts', 'export const s = 0;\n');
    writeFileRel(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1,
      base_branch: 'main',
      trunk_branch: 'port/main',
      paths: { port_paths: ['src/**'] },
    }));
    const b0 = commitAll(repo, 'base b0');
    writeFileRel(repo, 'src/rollback.ts', 'export const v = 1;\n');
    const b1 = commitAll(repo, 'base b1 upgrades rollback.ts');

    // 9a: Synced trunk rolls src/rollback.ts back to b0 -> must NOT get clean-replay coincidence exemption!
    git(repo, ['checkout', '-q', '-b', 'port/main', b1]);
    writeFileRel(repo, 'src/rollback.ts', 'export const v = 0;\n');
    const trunkRollback = commitAll(repo, 'synced trunk rolls back rollback.ts to b0');
    const rbFail = runPort(['check-slice', '--ci', '--base', 'main', '--head', trunkRollback, '--json'], { cwd: repo, stateRoot });
    expect(rbFail.status).toBe(1);
    expect(rbFail.json().error.code).toBe('PORT_SLICE_BLOB_REVERT');
    expect(rbFail.json().result.blob_reverts[0].kind).toBe('superseded_base_blob');

    // 9b: Standalone check-slice --plan forwards plan.merge_base even when trunk is synced to live main
    git(repo, ['checkout', '-q', 'main']);
    writeFileRel(repo, 'src/retire.ts', 'export const r = 1;\n');
    const b2 = commitAll(repo, 'base edits retire.ts after plan b1');
    git(repo, ['branch', '-f', 'port/main', b2]);
    git(repo, ['checkout', '-q', '-b', 'del-retire', b2]);
    git(repo, ['rm', '-q', 'src/retire.ts']);
    commitAll(repo, 'delete retire.ts');
    const planFile = path.join(root, 'stale-plan.json');
    fs.writeFileSync(planFile, JSON.stringify({
      plan_status: 'verified',
      merge_base: b1,
      trunk_sha: b2,
      cap_source_lines: 5000,
      line_count_mode: 'changed',
      slices: [{ id: 'slice-01', files: [], deleted_files: ['src/retire.ts'], depends_on_slices: [], verification: 'verified', ready_to_cut: true }],
    }));
    const planDelFail = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--plan', planFile, '--slice', 'slice-01', '--json'], { cwd: repo, stateRoot });
    expect(planDelFail.status).toBe(1);
    expect(planDelFail.json().error.code).toBe('PORT_SLICE_BLOB_REVERT');
    expect(planDelFail.json().result.blob_reverts[0].kind).toBe('base_changed_file_deleted');

    // 9c: Base T (regular file -> symlink) change after trunk diverged, then candidate deletes it -> caught!
    git(repo, ['checkout', '-q', 'main']);
    git(repo, ['branch', '-f', 'port/main', b2]);
    fs.unlinkSync(path.join(repo, 'src/sym.ts'));
    fs.symlinkSync('rollback.ts', path.join(repo, 'src/sym.ts'));
    const b3 = commitAll(repo, 'base converts sym.ts to symlink');
    git(repo, ['checkout', '-q', '-b', 'del-sym', b3]);
    git(repo, ['rm', '-q', 'src/sym.ts']);
    commitAll(repo, 'delete sym.ts after base type change');
    const symFail = runPort(['check-slice', '--ci', '--base', 'main', '--head', 'HEAD', '--json'], { cwd: repo, stateRoot });
    expect(symFail.status).toBe(1);
    expect(symFail.json().error.code).toBe('PORT_SLICE_BLOB_REVERT');
    expect(symFail.json().result.blob_reverts[0].kind).toBe('base_changed_file_deleted');

    // 9d: Unknown depends_on_slices in plan.json is rejected by cut with PORT_USAGE
    const badDepPlan = path.join(root, 'bad-dep.json');
    fs.writeFileSync(badDepPlan, JSON.stringify({
      plan_status: 'verified',
      merge_base: b0,
      trunk_sha: b2,
      cap_source_lines: 5000,
      line_count_mode: 'changed',
      slices: [{ id: 'slice-01', files: ['src/retire.ts'], deleted_files: [], depends_on_slices: ['slice-999'], verification: 'verified', ready_to_cut: true }],
    }));
    const badDepRes = runPort(['cut', '--plan', badDepPlan, '--slice', 'slice-01', '--branch', 'cut/bad-dep', '--allow-unverified', '--no-fetch', '--json'], { cwd: repo, stateRoot });
    expect(badDepRes.status).toBe(2);
    expect(badDepRes.json().error.code).toBe('PORT_USAGE');

    // 9e: cut --base <raw SHA> without --no-fetch refuses with PORT_USAGE
    const rawShaCut = runPort(['cut', '--plan', badDepPlan, '--slice', 'slice-01', '--base', b0, '--override-base', '--branch', 'cut/raw-sha', '--allow-unverified', '--json'], { cwd: repo, stateRoot });
    expect(rawShaCut.status).toBe(2);
    expect(rawShaCut.json().error.code).toBe('PORT_USAGE');

    // 9f: Candidate template executes untrusted parity commands in a step with ZERO GH_TOKEN / github.token
    const candYml = fs.readFileSync(path.join(ROOT, 'port/templates/port-slice-pr-candidate.yml'), 'utf8');
    const execStep = candYml.split('- name: Execute required slice parity tests')[1] ?? '';
    expect(execStep).toContain('port-slice-args.nul');
    expect(execStep).not.toMatch(/GH_TOKEN|github\.token/);
  }, 60_000);
});
