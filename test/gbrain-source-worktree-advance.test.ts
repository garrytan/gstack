/**
 * #2516: the brain worktree gbrain indexes must advance on the daily sync —
 * and the unattended advance path must be SAFE: refuse dirty worktrees,
 * refuse anything that is not a worktree of the artifacts repo, and never
 * force-remove. (Pre-fix, the worktree only moved when setup-gbrain /
 * sync-gbrain / brain-restore ran, so brains silently served stale pages.)
 */
import { describe, test as _test, expect, beforeEach, afterEach } from 'bun:test';
const test = (name: string, fn: any) => _test(name, fn, 30000);
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawnSync } from 'child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin');

let tmpHome: string;

function run(argv: string[], env: Record<string, string> = {}) {
  const full = path.join(BIN, argv[0]);
  const res = spawnSync(full, argv.slice(1), {
    env: { ...process.env, HOME: tmpHome, GSTACK_HOME: tmpHome, ...env },
    encoding: 'utf-8',
    cwd: ROOT,
    timeout: 30_000,
  });
  return { stdout: res.stdout || '', stderr: res.stderr || '', status: res.status ?? -1 };
}

function git(args: string[], cwd: string) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf-8', timeout: 30_000 });
  return { stdout: (res.stdout || '').trim(), status: res.status ?? -1 };
}

function commit(cwd: string, msg: string): string {
  fs.appendFileSync(path.join(cwd, 'artifact.md'), `${msg}\n`);
  git(['add', 'artifact.md'], cwd);
  git(['commit', '-q', '-m', msg], cwd);
  return git(['rev-parse', 'HEAD'], cwd).stdout;
}

const worktreePath = () => path.join(tmpHome, '.gstack-brain-worktree');

function makeArtifactsRepoWithWorktree(): { head: string } {
  git(['init', '-q', '-b', 'main'], tmpHome);
  git(['config', 'user.email', 't@t'], tmpHome);
  git(['config', 'user.name', 't'], tmpHome);
  const head = commit(tmpHome, 'seed');
  git(['worktree', 'add', '--detach', worktreePath(), head], tmpHome);
  return { head };
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wtree-adv-home-'));
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('gstack-gbrain-source-wireup --advance-only (#2516)', () => {
  test('advances a clean, behind worktree to the parent HEAD', () => {
    makeArtifactsRepoWithWorktree();
    const newHead = commit(tmpHome, 'second');
    const r = run(['gstack-gbrain-source-wireup', '--advance-only']);
    expect(r.status).toBe(0);
    expect(r.stdout + r.stderr).toContain('advanced');
    expect(git(['rev-parse', 'HEAD'], worktreePath()).stdout).toBe(newHead);
  });

  test('up-to-date worktree is a no-op', () => {
    const { head } = makeArtifactsRepoWithWorktree();
    const r = run(['gstack-gbrain-source-wireup', '--advance-only']);
    expect(r.status).toBe(0);
    expect(r.stdout + r.stderr).toContain('up-to-date');
    expect(git(['rev-parse', 'HEAD'], worktreePath()).stdout).toBe(head);
  });

  test('REFUSES a dirty worktree — local changes are never advanced away', () => {
    const { head } = makeArtifactsRepoWithWorktree();
    commit(tmpHome, 'second');
    fs.writeFileSync(path.join(worktreePath(), 'artifact.md'), 'local edit\n');
    const r = run(['gstack-gbrain-source-wireup', '--advance-only']);
    expect(r.status).toBe(0); // benign skip, not a hard failure
    expect(r.stderr).toContain('local changes');
    expect(git(['rev-parse', 'HEAD'], worktreePath()).stdout).toBe(head); // untouched
    expect(fs.readFileSync(path.join(worktreePath(), 'artifact.md'), 'utf-8')).toBe('local edit\n');
  });

  test('REFUSES a path that is not a worktree of the artifacts repo', () => {
    makeArtifactsRepoWithWorktree();
    // A standalone user repo masquerading as the brain worktree.
    const userRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'wtree-adv-user-'));
    try {
      git(['init', '-q', '-b', 'main'], userRepo);
      git(['config', 'user.email', 't@t'], userRepo);
      git(['config', 'user.name', 't'], userRepo);
      const userHead = commit(userRepo, 'user work');
      const r = run(['gstack-gbrain-source-wireup', '--advance-only'], {
        GSTACK_BRAIN_WORKTREE: userRepo,
      });
      expect(r.status).toBe(0);
      expect(r.stderr).toContain('not a worktree of');
      expect(git(['rev-parse', 'HEAD'], userRepo).stdout).toBe(userHead); // untouched
    } finally {
      fs.rmSync(userRepo, { recursive: true, force: true });
    }
  });

  test('missing worktree is a benign skip', () => {
    git(['init', '-q', '-b', 'main'], tmpHome);
    git(['config', 'user.email', 't@t'], tmpHome);
    git(['config', 'user.name', 't'], tmpHome);
    commit(tmpHome, 'seed');
    const r = run(['gstack-gbrain-source-wireup', '--advance-only']);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('no managed worktree');
  });

  test('never contains a force-remove on the advance-only path (static pin)', () => {
    // The unattended path must not be able to delete local worktree changes:
    // do_advance_only may not call safe_rm_worktree, `worktree remove`, or rm -rf.
    const src = fs.readFileSync(path.join(BIN, 'gstack-gbrain-source-wireup'), 'utf-8');
    const fn = src.slice(src.indexOf('do_advance_only()'), src.indexOf('do_uninstall()'));
    expect(fn.length).toBeGreaterThan(100);
    expect(fn).not.toContain('safe_rm_worktree');
    expect(fn).not.toContain('worktree remove');
    expect(fn).not.toContain('rm -rf');
  });
});

describe('brain-sync --once advance wiring (#2516, #4179)', () => {
  const stamp = () => path.join(tmpHome, '.brain-worktree-last-advance');

  test('every drain advances a behind worktree, with no daily window', () => {
    makeArtifactsRepoWithWorktree();
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'artifacts-only']);
    const second = commit(tmpHome, 'second');
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    expect(git(['rev-parse', 'HEAD'], worktreePath()).stdout).toBe(second);
    const third = commit(tmpHome, 'third');
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    expect(git(['rev-parse', 'HEAD'], worktreePath()).stdout).toBe(third);
    expect(fs.existsSync(stamp())).toBe(false);
  });

  test("the advance runs after the drain's own commit, so the worktree holds what it just published", () => {
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'wtree-adv-remote-'));
    try {
      spawnSync('git', ['init', '--bare', '-q', '-b', 'main', bare], { timeout: 30_000 });
      expect(run(['gstack-artifacts-init', '--remote', bare]).status).toBe(0);
      run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
      git(['worktree', 'add', '--detach', worktreePath(), 'HEAD'], tmpHome);
      fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
      fs.writeFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'), '{"skill":"x","insight":"y","ts":"2026-11-22T10:00:00Z"}\n');
      run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
      expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
      expect(git(['log', '-1', '--format=%s'], tmpHome).stdout).toMatch(/^sync: 1 file/);
      expect(git(['rev-parse', 'HEAD'], worktreePath()).stdout).toBe(git(['rev-parse', 'HEAD'], tmpHome).stdout);
      expect(fs.existsSync(path.join(worktreePath(), 'projects/p/learnings.jsonl'))).toBe(true);
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
  });

  test('a drain whose push the transcript consent refuses leaves the worktree where it was', () => {
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'wtree-adv-remote-'));
    try {
      spawnSync('git', ['init', '--bare', '-q', '-b', 'main', bare], { timeout: 30_000 });
      expect(run(['gstack-artifacts-init', '--remote', bare]).status).toBe(0);
      run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
      const head = git(['rev-parse', 'HEAD'], tmpHome).stdout;
      git(['worktree', 'add', '--detach', worktreePath(), head], tmpHome);
      fs.mkdirSync(path.join(tmpHome, 'transcripts'), { recursive: true });
      fs.writeFileSync(path.join(tmpHome, 'transcripts/session.md'), 'a transcript page\n');
      git(['add', '-f', 'transcripts/session.md'], tmpHome);
      git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'transcript'], tmpHome);
      fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
      fs.writeFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'), '{"skill":"x","insight":"y","ts":"2026-11-22T10:00:00Z"}\n');
      run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
      expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
      const status = JSON.parse(fs.readFileSync(path.join(tmpHome, '.brain-sync-status.json'), 'utf-8'));
      expect(status.message).toContain('outside your transcript consent');
      expect(git(['log', '-1', '--format=%s'], tmpHome).stdout).toMatch(/^sync: 1 file/);
      expect(git(['rev-parse', 'HEAD'], worktreePath()).stdout).toBe(head);
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
  });

  test('a refused advance holds retries for 24h; a later success clears the hold', () => {
    const { head } = makeArtifactsRepoWithWorktree();
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'artifacts-only']);
    const second = commit(tmpHome, 'second');
    fs.writeFileSync(path.join(worktreePath(), 'artifact.md'), 'local edit\n');
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    expect(git(['rev-parse', 'HEAD'], worktreePath()).stdout).toBe(head);
    expect(fs.existsSync(stamp())).toBe(true);

    git(['checkout', '--', 'artifact.md'], worktreePath());
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    expect(git(['rev-parse', 'HEAD'], worktreePath()).stdout).toBe(head);

    fs.writeFileSync(stamp(), String(Math.floor(Date.now() / 1000) - 90000));
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    expect(git(['rev-parse', 'HEAD'], worktreePath()).stdout).toBe(second);
    expect(fs.existsSync(stamp())).toBe(false);
  });
});

// #5671: the advance moved the worktree but never re-indexed it, so pages the
// drain just published stayed out of gbrain until a manual /sync-gbrain. The
// advance now runs `gbrain sync --source <id>` for a registered source, warns
// (exit 0) when that sync fails, and retries on the next advance until a sync
// of the current HEAD succeeds.
describe('--advance-only re-indexes the source it advanced (#5671)', () => {
  const ID = 'gstack-artifacts-alice-example';
  const marker = () => path.join(tmpHome, '.brain-worktree-last-synced');
  let fakeBin: string;
  let callLog: string;

  function fakeGbrain(opts: { registered?: boolean; syncRc?: number } = {}) {
    fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'wtree-adv-fakebin-'));
    callLog = path.join(fakeBin, 'calls.log');
    const sources = opts.registered === false ? [] : [{ id: ID, local_path: worktreePath() }];
    fs.writeFileSync(path.join(fakeBin, 'sources.json'), JSON.stringify({ sources }));
    fs.writeFileSync(path.join(fakeBin, 'gbrain'), `#!/bin/bash
echo "gbrain $*" >> "${callLog}"
case "$1 $2" in
  "--version "*) echo "gbrain 0.60.0" ;;
  "sources list") cat "${path.join(fakeBin, 'sources.json')}" ;;
  "sync --help") echo "usage: gbrain sync [--source <id>]" ;;
  sync*) if [ "${opts.syncRc ?? 0}" != 0 ]; then echo "connect postgres://alice:hunter2@db.example/brain refused" >&2; exit ${opts.syncRc}; fi; echo "1 page imported" ;;
  *) echo "fake gbrain: unhandled $*" >&2; exit 99 ;;
esac
`, { mode: 0o755 });
  }

  const syncCalls = () => (fs.existsSync(callLog) ? fs.readFileSync(callLog, 'utf-8') : '')
    .split('\n').filter((l) => l.startsWith('gbrain sync') && !l.includes('--help'));

  function advance(env: Record<string, string> = {}) {
    return run(['gstack-gbrain-source-wireup', '--advance-only'], {
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}`,
      GSTACK_BRAIN_NO_SYNC: '0',
      ...env,
    });
  }

  function artifactsRepoWithOrigin() {
    const seeded = makeArtifactsRepoWithWorktree();
    git(['remote', 'add', 'origin', `https://example.com/acme-example/${ID}.git`], tmpHome);
    return seeded;
  }

  afterEach(() => fs.rmSync(fakeBin, { recursive: true, force: true }));

  test('an advance syncs the registered source by id and records the synced HEAD', () => {
    artifactsRepoWithOrigin();
    fakeGbrain();
    const second = commit(tmpHome, 'second');
    const r = advance();
    expect(r.status).toBe(0);
    expect(git(['rev-parse', 'HEAD'], worktreePath()).stdout).toBe(second);
    expect(syncCalls()).toEqual([`gbrain sync --source ${ID}`]);
    expect(fs.readFileSync(marker(), 'utf-8').trim()).toBe(second);
  });

  test('a failed sync warns with exit 0, redacts the URL, records nothing, and the next run retries', () => {
    artifactsRepoWithOrigin();
    fakeGbrain({ syncRc: 1 });
    const second = commit(tmpHome, 'second');
    const r = advance();
    expect(r.status).toBe(0);
    expect(r.stderr).toContain(`advance-only: advanced but gbrain sync --source ${ID} failed; pages are not indexed yet. Run gstack-gbrain-source-wireup to repair.`);
    expect(r.stderr).not.toContain('hunter2');
    expect(fs.existsSync(marker())).toBe(false);
    expect(git(['rev-parse', 'HEAD'], worktreePath()).stdout).toBe(second);

    fakeGbrain({ syncRc: 0 });
    const again = advance();
    expect(again.status).toBe(0);
    expect(again.stdout + again.stderr).toContain('up-to-date');
    expect(syncCalls()).toEqual([`gbrain sync --source ${ID}`]);
    expect(fs.readFileSync(marker(), 'utf-8').trim()).toBe(second);
  });

  test('an up-to-date worktree whose HEAD is already synced does not sync again', () => {
    const { head } = artifactsRepoWithOrigin();
    fakeGbrain();
    fs.writeFileSync(marker(), `${head}\n`);
    expect(advance().status).toBe(0);
    expect(syncCalls()).toEqual([]);
  });

  test('no sync when sync is switched off, the source is not registered, or no id can be derived', () => {
    makeArtifactsRepoWithWorktree(); // no origin remote: no derivable id
    fakeGbrain();
    const second = commit(tmpHome, 'second');
    expect(advance().status).toBe(0);
    expect(git(['rev-parse', 'HEAD'], worktreePath()).stdout).toBe(second);
    expect(syncCalls()).toEqual([]);

    git(['remote', 'add', 'origin', `https://example.com/acme-example/${ID}.git`], tmpHome);
    commit(tmpHome, 'third');
    expect(advance({ GSTACK_BRAIN_NO_SYNC: '1' }).status).toBe(0);
    expect(syncCalls()).toEqual([]);

    fakeGbrain({ registered: false });
    commit(tmpHome, 'fourth');
    expect(advance().status).toBe(0);
    expect(syncCalls()).toEqual([]);
    expect(fs.existsSync(marker())).toBe(false);
  });

  test('a refused dirty worktree is not synced', () => {
    artifactsRepoWithOrigin();
    fakeGbrain();
    commit(tmpHome, 'second');
    fs.writeFileSync(path.join(worktreePath(), 'artifact.md'), 'local edit\n');
    const r = advance();
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('local changes');
    expect(syncCalls()).toEqual([]);
  });
});
