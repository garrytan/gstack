/**
 * CLI end-to-end tests for bin/gstack-approvals outcome subcommands
 * (record, close, check-retry, show, list) — POSIX shebangs; skip on win32.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { spawnSync } from '../lib/spawn-sync';

const ROOT = path.resolve(import.meta.dir, '..');
const APPROVALS_BIN = path.join(ROOT, 'bin', 'gstack-approvals');

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) {
    const d = dirs.pop()!;
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

function makeCliFixture(name: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `outcome-cli-${name}-`));
  dirs.push(root);
  const repo = path.join(root, 'repo');
  const stateRoot = path.join(root, 'state');
  const mirrorRoot = path.join(root, 'mirror', 'outcomes');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_PROJECT_SLUG: `cli-${name}`,
    GSTACK_APPROVALS_MIRROR: '1',
    GSTACK_OUTCOMES_DIR: mirrorRoot,
  };
  delete env.GSTACK_APPROVALS_DIR;
  delete env.GSTACK_CAPY;

  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 15_000, env });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return (r.stdout ?? '').trim();
  };
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test Author');
  git('config', 'user.email', 'test@example.com');
  const commit = (file: string, content: string, msg: string) => {
    const abs = path.join(repo, file);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    git('add', file);
    git('commit', '-m', msg);
    return git('rev-parse', 'HEAD');
  };
  commit('README.md', '# cli fixture\n', 'init');

  const runApprovals = (args: string[], extraEnv?: NodeJS.ProcessEnv) =>
    spawnSync('bun', [...bunIsolationArgs(), APPROVALS_BIN, ...args], {
      cwd: repo,
      encoding: 'utf8',
      timeout: 15_000,
      env: extraEnv ? { ...env, ...extraEnv } : env,
    });

  return { root, repo, stateRoot, mirrorRoot, env, git, commit, runApprovals };
}

const futureIso = (days = 7) => new Date(Date.now() + days * 86_400_000).toISOString();

describe.skipIf(process.platform === 'win32')('gstack-approvals outcome CLI end-to-end', () => {
  test('full CLI lifecycle: record -> show -> list -> rebased cap-reset refused (exit 3) -> distinct Path B allowed (exit 0) -> close (exit 0)', () => {
    const fx = makeCliFixture('lifecycle');
    fx.git('checkout', '-b', 'feat/attempt-1');
    const h1 = fx.commit('lib/a.ts', 'export const a = 1;\n', 'attempt 1');

    // 1. Removed --stopped-head flag must fail with usage exit 2
    const removedFlag = fx.runApprovals([
      'outcome', 'record', '--parent', 'OBJ-CLI-1', '--status', 'implementation_rejected',
      '--path', 'path_a_ruled_finish', '--owner', 'Captain CLI', '--checkpoint', futureIso(5),
      '--evidence', 'test/a.test.ts', '--target-head', h1, '--stopped-head', h1,
    ]);
    expect(removedFlag.status).toBe(2);
    expect(removedFlag.stderr).toContain('unknown argument --stopped-head');

    // 2. Record Path B rejection via CLI (--json)
    const rec = fx.runApprovals([
      'outcome', 'record', '--parent', 'OBJ-CLI-1', '--status', 'implementation_rejected',
      '--path', 'path_b_reproducer_retry', '--owner', 'Captain CLI', '--checkpoint', futureIso(5),
      '--evidence', `commit:${h1.slice(0, 12)}`, '--mechanism', 'approach-one', '--base', 'main', '--json',
    ]);
    expect(rec.status, rec.stderr).toBe(0);
    const recJson = JSON.parse(rec.stdout);
    expect(recJson.record.parent_outcome_id).toBe('OBJ-CLI-1');
    expect(recJson.record.parent_state).toBe('open');
    expect('base_ref' in recJson.record.revision).toBe(false);

    // 3. Show & list report open parent
    const show = fx.runApprovals(['outcome', 'show', '--parent', 'OBJ-CLI-1']);
    expect(show.status, show.stderr).toBe(0);
    expect(show.stdout).toContain('OUTCOME: parent=OBJ-CLI-1 parent_state=open status=implementation_rejected');

    const list = fx.runApprovals(['outcome', 'list', '--json']);
    expect(list.status, list.stderr).toBe(0);
    const listJson = JSON.parse(list.stdout);
    expect(listJson.parents).toHaveLength(1);
    expect(listJson.parents[0].parent_outcome_id).toBe('OBJ-CLI-1');

    // 4. Rebased fresh branch with identical patch is refused with exit 3 (outcome_cap_reset_refused)
    fx.git('checkout', 'main');
    fx.commit('docs/main.md', 'advance main\n', 'advance');
    fx.git('checkout', '-b', 'feat/rebased-attempt-1');
    fx.commit('lib/a.ts', 'export const a = 1;\n', 'rebased identical');
    const resetRefused = fx.runApprovals([
      'outcome', 'check-retry', '--parent', 'OBJ-CLI-1',
      '--mechanism', 'approach-two', '--reproducer', 'test/a.test.ts', '--base', 'main',
    ]);
    expect(resetRefused.status).toBe(3);
    expect(resetRefused.stderr).toContain('outcome_cap_reset_refused');

    // 5. Distinct branch & mechanism allowed with exit 0
    fx.git('checkout', 'main');
    fx.git('checkout', '-b', 'feat/attempt-2');
    fx.commit('lib/a.ts', 'export const a = 200;\n', 'distinct implementation');
    const okRetry = fx.runApprovals([
      'outcome', 'check-retry', '--parent', 'OBJ-CLI-1',
      '--mechanism', 'approach-two', '--reproducer', 'test/a.test.ts', '--base', 'main',
    ]);
    expect(okRetry.status, okRetry.stderr).toBe(0);
    expect(okRetry.stdout).toContain('OUTCOME_RETRY_ALLOWED: parent=OBJ-CLI-1 attempt=2');

    // 6. Close via outcome record refused (must use outcome close, exit 3)
    const wrongSub = fx.runApprovals([
      'outcome', 'record', '--parent', 'OBJ-CLI-1', '--status', 'objective_invalidated',
      '--path', 'path_c_abandon_supersede', '--owner', 'Captain CLI', '--evidence', 'docs/shelved.md',
    ]);
    expect(wrongSub.status).toBe(3);
    expect(wrongSub.stderr).toContain('outcome_abandon_unapproved');

    // 7. Close via outcome close succeeds (exit 0) and show/list reflect closed state
    const closed = fx.runApprovals([
      'outcome', 'close', '--parent', 'OBJ-CLI-1', '--owner', 'Captain CLI',
      '--evidence', 'docs/shelved.md', '--rationale', 'Empirical benchmark falsified gain',
      '--authority', 'Project Owner', '--words', 'Close and preserve write-up',
      '--dead-end', 'empirical_falsification', '--base', 'main',
    ]);
    expect(closed.status, closed.stderr).toBe(0);
    expect(closed.stdout).toContain('OUTCOME_RECORDED:');
    expect(closed.stdout).toContain('parent_state=closed');

    const showClosed = fx.runApprovals(['outcome', 'show', '--parent', 'OBJ-CLI-1', '--json']);
    expect(showClosed.status).toBe(0);
    expect(JSON.parse(showClosed.stdout).parent_state).toBe('closed');
  }, 30_000);

  test('CLI exit codes for Path A exhaustion (exit 3), corrupt JSONL (exit 1), and refused mirror escape (exit 1)', () => {
    const fx = makeCliFixture('exits');
    fx.git('checkout', '-b', 'feat/pa-cli');
    fx.commit('lib/p.ts', 'export const p = 1;\n', 'S');
    const t1 = fx.commit('lib/p.ts', 'export const p = 2;\n', 'T1');

    const pa1 = fx.runApprovals([
      'outcome', 'record', '--parent', 'OBJ-CLI-2', '--status', 'implementation_rejected',
      '--path', 'path_a_ruled_finish', '--owner', 'Captain CLI', '--checkpoint', futureIso(4),
      '--evidence', 'test/p.test.ts', '--target-head', t1, '--base', 'main',
    ]);
    expect(pa1.status, pa1.stderr).toBe(0);

    const t2 = fx.commit('lib/p.ts', 'export const p = 3;\n', 'T2');
    const pa2 = fx.runApprovals([
      'outcome', 'record', '--parent', 'OBJ-CLI-2', '--status', 'implementation_rejected',
      '--path', 'path_a_ruled_finish', '--owner', 'Captain CLI', '--checkpoint', futureIso(4),
      '--evidence', 'test/p.test.ts', '--target-head', t2, '--base', 'main',
    ]);
    expect(pa2.status).toBe(3);
    expect(pa2.stderr).toContain('outcome_path_a_exhausted');

    // Mirror outside tmpdir fails with exit 1 (APPROVAL_RECORD_WRITE_FAILED)
    const outsideMirror = path.join(os.homedir(), '.gstack-cli-escape-never-written');
    const escaped = fx.runApprovals([
      'outcome', 'record', '--parent', 'OBJ-CLI-3', '--status', 'implementation_rejected',
      '--path', 'path_b_reproducer_retry', '--owner', 'Captain CLI', '--checkpoint', futureIso(4),
      '--evidence', 'test/p.test.ts', '--base', 'main',
    ], { GSTACK_OUTCOMES_DIR: outsideMirror });
    expect(escaped.status).toBe(1);
    expect(escaped.stderr).toContain('APPROVAL_RECORD_WRITE_FAILED');
    expect(fs.existsSync(outsideMirror)).toBe(false);

    // Corrupt JSONL fails outcome show and list with exit 1
    const outcomesDir = path.join(fx.stateRoot, 'projects', 'cli-exits', 'outcomes');
    fs.writeFileSync(path.join(outcomesDir, 'bad.jsonl'), '{not valid json\n');
    const badList = fx.runApprovals(['outcome', 'list']);
    expect(badList.status).toBe(1);
    expect(badList.stderr).toContain('ARTIFACT_MALFORMED_JSONL');
  }, 30_000);
});
