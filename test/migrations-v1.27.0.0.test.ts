/**
 * v1.27.0.0 migration — gstack-brain → gstack-artifacts rename.
 *
 * Exercises the journaled migration in a temp HOME with mocked gh / git /
 * gbrain. Tests the four host-mode cases (GitHub, GitLab, remote-MCP,
 * nothing-to-migrate) plus interruption resume.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const MIGRATION = path.join(ROOT, 'gstack-upgrade', 'migrations', 'v1.27.0.0.sh');

let tmpHome: string;
let fakeBinDir: string;

function makeFakeGh(opts: { authStatus?: 'ok' | 'fail'; renameSucceeds?: boolean; alreadyRenamed?: boolean } = {}) {
  const authStatus = opts.authStatus ?? 'ok';
  const renameSucceeds = opts.renameSucceeds ?? true;
  const alreadyRenamed = opts.alreadyRenamed ?? false;
  const callLog = path.join(fakeBinDir, 'gh-calls.log');
  const script = `#!/bin/bash
echo "gh $@" >> "${callLog}"
case "$1" in
  auth) ${authStatus === 'ok' ? 'exit 0' : 'exit 1'} ;;
  repo)
    shift
    case "$1" in
      view)
        # gh repo view <name>
        shift
        ${alreadyRenamed ? `if echo "$@" | grep -q gstack-artifacts; then exit 0; else exit 1; fi` : `exit 1`}
        ;;
      rename) ${renameSucceeds ? 'exit 0' : 'exit 1'} ;;
      edit) ${renameSucceeds ? 'exit 0' : 'exit 1'} ;;
    esac
    ;;
esac
exit 0
`;
  fs.writeFileSync(path.join(fakeBinDir, 'gh'), script, { mode: 0o755 });
}

function makeFakeGbrain(opts: { hasOldSource?: boolean; addSucceeds?: boolean; removeSucceeds?: boolean } = {}) {
  const hasOld = opts.hasOldSource ?? true;
  const addOk = opts.addSucceeds ?? true;
  const rmOk = opts.removeSucceeds ?? true;
  const callLog = path.join(fakeBinDir, 'gbrain-calls.log');
  const script = `#!/bin/bash
echo "gbrain $@" >> "${callLog}"
case "$1 $2" in
  "sources list")
    ${hasOld ? `echo "gstack-brain-testuser ~/.gstack-brain-worktree"` : 'true'}
    exit 0
    ;;
  "sources add") ${addOk ? 'exit 0' : 'exit 1'} ;;
  "sources remove") ${rmOk ? 'exit 0' : 'exit 1'} ;;
esac
exit 0
`;
  fs.writeFileSync(path.join(fakeBinDir, 'gbrain'), script, { mode: 0o755 });
}

function run(extraEnv: Record<string, string> = {}, input = ''): { code: number; stdout: string; stderr: string } {
  const r = spawnSync(MIGRATION, [], {
    env: {
      PATH: `${fakeBinDir}:${path.join(ROOT, 'bin')}:/usr/bin:/bin:/opt/homebrew/bin`,
      HOME: tmpHome,
      USER: 'testuser',
      // Empty stdin = non-interactive. Since #1383 the script SKIPS by
      // default in that context (a remote repo rename is consent-shaped);
      // the harness opts in explicitly, simulating a consenting unattended
      // run. The default-skip contract has its own test below.
      GSTACK_MIGRATE_ASSUME_YES: '1',
      ...extraEnv,
    },
    encoding: 'utf-8',
    input,
    cwd: tmpHome,
    timeout: 30_000,
  });
  return { code: r.status ?? -1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-v1.27-'));
  fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-v1.27-fake-'));
  fs.mkdirSync(path.join(tmpHome, '.gstack'), { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.rmSync(fakeBinDir, { recursive: true, force: true });
});

describe('v1.27.0.0 migration — nothing to migrate', () => {
  test('no legacy state → exits 0, writes done touchfile, no journal', () => {
    // Fresh HOME: no brain-remote.txt, no .gstack/.git
    const r = run();
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('nothing to migrate');
    expect(fs.existsSync(path.join(tmpHome, '.gstack/.migrations/v1.27.0.0.done'))).toBe(true);
    expect(fs.existsSync(path.join(tmpHome, '.gstack/.migrations/v1.27.0.0.journal'))).toBe(false);
  });

  test('done touchfile present → exits 0 silently (no re-prompt)', () => {
    fs.mkdirSync(path.join(tmpHome, '.gstack/.migrations'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.gstack/.migrations/v1.27.0.0.done'), '');
    const r = run();
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
  });

  test('skipped-by-user touchfile → exits 0 silently', () => {
    fs.mkdirSync(path.join(tmpHome, '.gstack/.migrations'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.gstack/.migrations/v1.27.0.0.skipped-by-user'), '');
    fs.writeFileSync(path.join(tmpHome, '.gstack-brain-remote.txt'), 'https://github.com/x/gstack-brain-testuser');
    const r = run();
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
  });
});

describe('v1.27.0.0 migration — GitHub host (non-interactive)', () => {
  beforeEach(() => {
    fs.writeFileSync(
      path.join(tmpHome, '.gstack-brain-remote.txt'),
      'https://github.com/testuser/gstack-brain-testuser\n'
    );
    fs.writeFileSync(
      path.join(tmpHome, '.gstack/config.yaml'),
      'gbrain_sync_mode: full\ngbrain_sync_mode_prompted: true\n'
    );
    makeFakeGh({});
  });

  test('renames repo, mvs remote.txt, rewrites config key, writes done', () => {
    const r = run();
    expect(r.code).toBe(0);
    // gh rename was called (or edit fallback).
    const ghLog = fs.readFileSync(path.join(fakeBinDir, 'gh-calls.log'), 'utf-8');
    expect(ghLog).toMatch(/gh repo (rename|edit)/);
    // Old remote.txt is gone, new one exists with rewritten URL.
    expect(fs.existsSync(path.join(tmpHome, '.gstack-brain-remote.txt'))).toBe(false);
    const newUrl = fs.readFileSync(path.join(tmpHome, '.gstack-artifacts-remote.txt'), 'utf-8').trim();
    expect(newUrl).toBe('https://github.com/testuser/gstack-artifacts-testuser');
    // Config key renamed.
    const cfg = fs.readFileSync(path.join(tmpHome, '.gstack/config.yaml'), 'utf-8');
    expect(cfg).toContain('artifacts_sync_mode: full');
    expect(cfg).toContain('artifacts_sync_mode_prompted: true');
    expect(cfg).not.toContain('gbrain_sync_mode');
    // Done touchfile written, journal cleared.
    expect(fs.existsSync(path.join(tmpHome, '.gstack/.migrations/v1.27.0.0.done'))).toBe(true);
    expect(fs.existsSync(path.join(tmpHome, '.gstack/.migrations/v1.27.0.0.journal'))).toBe(false);
  });

  test('idempotent: re-run after success is a no-op', () => {
    run();
    const r2 = run();
    expect(r2.code).toBe(0);
    expect(r2.stderr).toBe('');
  });

  test('repo already renamed (gh repo view succeeds with new name) → no rename attempt', () => {
    makeFakeGh({ alreadyRenamed: true });
    const r = run();
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('already named');
  });
});

describe('v1.27.0.0 migration — #1383 consent + failure-stays-pending contract', () => {
  beforeEach(() => {
    fs.writeFileSync(
      path.join(tmpHome, '.gstack-brain-remote.txt'),
      'https://github.com/testuser/gstack-brain-testuser\n'
    );
    fs.writeFileSync(
      path.join(tmpHome, '.gstack/config.yaml'),
      'gbrain_sync_mode: full\n'
    );
    makeFakeGh({});
  });

  test('non-interactive without opt-in: skips for now, touches NOTHING', () => {
    const r = run({ GSTACK_MIGRATE_ASSUME_YES: '0' });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('skipping for now');
    expect(r.stderr).toContain('GSTACK_MIGRATE_ASSUME_YES=1');
    // The remediation must be REAL: a direct invocation of this script.
    // `/setup-gbrain --rerun-migration` never existed, and the runners'
    // version windows never re-select a passed migration, so "will ask
    // again next upgrade" was false.
    expect(r.stderr).toContain('v1.27.0.0.sh');
    expect(r.stderr).not.toContain('--rerun-migration');
    expect(r.stderr).not.toContain('ask again');
    // Old state untouched, nothing recorded as done.
    expect(fs.existsSync(path.join(tmpHome, '.gstack-brain-remote.txt'))).toBe(true);
    expect(fs.existsSync(path.join(tmpHome, '.gstack-artifacts-remote.txt'))).toBe(false);
    expect(fs.existsSync(path.join(tmpHome, '.gstack/.migrations/v1.27.0.0.done'))).toBe(false);
  });

  test('gh rename failure: step stays pending, migration exits INCOMPLETE, retry succeeds', () => {
    makeFakeGh({ renameSucceeds: false });
    const r = run();
    // Failure must be loud and the migration visibly incomplete — the old
    // behavior marked the failed step done and wrote the done touchfile,
    // permanently stranding a half-renamed install (#1383).
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('PENDING');
    expect(r.stderr).toContain('INCOMPLETE');
    // Honest remediation: direct invocation, not the nonexistent
    // /setup-gbrain --rerun-migration flag.
    expect(r.stderr).toContain('Re-run manually with:');
    expect(r.stderr).toContain('GSTACK_MIGRATE_ASSUME_YES=1');
    expect(r.stderr).not.toContain('--rerun-migration');
    expect(fs.existsSync(path.join(tmpHome, '.gstack/.migrations/v1.27.0.0.done'))).toBe(false);
    const journal = fs.readFileSync(
      path.join(tmpHome, '.gstack/.migrations/v1.27.0.0.journal'),
      'utf-8'
    );
    expect(journal).not.toContain('gh_repo_renamed');
    // Later steps DID run and are journaled (independent of step 1)...
    expect(journal).toContain('remote_txt_renamed');
    // ...but the remote keeps naming the repository that exists (#1437):
    // rewriting it here pointed the artifacts remote at a repo never renamed.
    const remote = () => fs.readFileSync(path.join(tmpHome, '.gstack-artifacts-remote.txt'), 'utf-8').trim();
    expect(remote()).toBe('https://github.com/testuser/gstack-brain-testuser');
    // A retry with working gh only redoes step 1, completes, and only then
    // points the remote at the renamed repository.
    makeFakeGh({});
    const r2 = run();
    expect(r2.code).toBe(0);
    expect(fs.existsSync(path.join(tmpHome, '.gstack/.migrations/v1.27.0.0.done'))).toBe(true);
    expect(remote()).toBe('https://github.com/testuser/gstack-artifacts-testuser');
  });

  test('A8 (#1437): gh rename and edit get the OWNER/REPO form gh requires', () => {
    run();
    const ghLog = fs.readFileSync(path.join(fakeBinDir, 'gh-calls.log'), 'utf-8');
    expect(ghLog).toContain('gh repo view testuser/gstack-artifacts-testuser');
    expect(ghLog).toMatch(/gh repo rename gstack-artifacts-testuser --repo testuser\/gstack-brain-testuser --yes/);
    expect(ghLog).not.toMatch(/--repo gstack-brain-testuser\b/);
  });
});

describe('v1.27.0.0 migration — interruption resume', () => {
  beforeEach(() => {
    fs.writeFileSync(
      path.join(tmpHome, '.gstack-brain-remote.txt'),
      'https://github.com/testuser/gstack-brain-testuser\n'
    );
    makeFakeGh({});
  });

  test('partial journal: skips already-done steps', () => {
    // Pre-plant journal with steps 1+2 marked done.
    const migDir = path.join(tmpHome, '.gstack/.migrations');
    fs.mkdirSync(migDir, { recursive: true });
    fs.writeFileSync(path.join(migDir, 'v1.27.0.0.journal'), 'gh_repo_renamed\nremote_txt_renamed\n');

    const r = run();
    expect(r.code).toBe(0);
    // gh should NOT have been called (step 1 already done).
    if (fs.existsSync(path.join(fakeBinDir, 'gh-calls.log'))) {
      const ghLog = fs.readFileSync(path.join(fakeBinDir, 'gh-calls.log'), 'utf-8');
      expect(ghLog).not.toMatch(/gh repo rename/);
      expect(ghLog).not.toMatch(/gh repo edit/);
    }
    // Final state: done touchfile written, journal removed.
    expect(fs.existsSync(path.join(migDir, 'v1.27.0.0.done'))).toBe(true);
    expect(fs.existsSync(path.join(migDir, 'v1.27.0.0.journal'))).toBe(false);
  });
});

describe('v1.27.0.0 migration — remote-MCP mode (step 5 prints, never executes)', () => {
  test('with mcpServers.gbrain.type=url → step 5 prints commands, doesn\'t call gbrain', () => {
    fs.writeFileSync(
      path.join(tmpHome, '.gstack-brain-remote.txt'),
      'https://github.com/testuser/gstack-brain-testuser\n'
    );
    fs.writeFileSync(
      path.join(tmpHome, '.claude.json'),
      JSON.stringify({ mcpServers: { gbrain: { type: 'url', url: 'https://example.com/mcp' } } })
    );
    makeFakeGh({});
    makeFakeGbrain({}); // installed, but should NOT be called for sources commands

    const r = run();
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('Remote MCP detected');
    expect(r.stderr).toContain('Send this to your brain admin');
    expect(r.stderr).toContain('gbrain sources add');

    // Confirm the script did NOT call `gbrain sources add/remove` locally.
    if (fs.existsSync(path.join(fakeBinDir, 'gbrain-calls.log'))) {
      const log = fs.readFileSync(path.join(fakeBinDir, 'gbrain-calls.log'), 'utf-8');
      expect(log).not.toMatch(/gbrain sources add/);
      expect(log).not.toMatch(/gbrain sources remove/);
    }
  });
});

describe('v1.27.0.0 migration — local CLI sources swap (codex Finding #6 ordering)', () => {
  test('add-new before remove-old (verify by call order in log)', () => {
    fs.writeFileSync(
      path.join(tmpHome, '.gstack-brain-remote.txt'),
      'https://github.com/testuser/gstack-brain-testuser\n'
    );
    fs.mkdirSync(path.join(tmpHome, '.gstack/.git'), { recursive: true }); // brain repo present
    makeFakeGh({});
    makeFakeGbrain({ hasOldSource: true });

    const r = run();
    expect(r.code).toBe(0);

    const log = fs.readFileSync(path.join(fakeBinDir, 'gbrain-calls.log'), 'utf-8');
    const addIdx = log.indexOf('gbrain sources add gstack-artifacts-testuser');
    const removeIdx = log.indexOf('gbrain sources remove gstack-brain-testuser');
    expect(addIdx).toBeGreaterThan(-1);
    expect(removeIdx).toBeGreaterThan(-1);
    // Critical: add must come BEFORE remove (no downtime window).
    expect(addIdx).toBeLessThan(removeIdx);
  });

  test('add fails → old source stays registered (no silent loss)', () => {
    fs.writeFileSync(
      path.join(tmpHome, '.gstack-brain-remote.txt'),
      'https://github.com/testuser/gstack-brain-testuser\n'
    );
    fs.mkdirSync(path.join(tmpHome, '.gstack/.git'), { recursive: true });
    makeFakeGh({});
    makeFakeGbrain({ addSucceeds: false });

    const r = run();
    expect(r.code).toBe(0); // step 5 warns, doesn't fail the migration
    expect(r.stderr).toContain('failed to add');
    const log = fs.readFileSync(path.join(fakeBinDir, 'gbrain-calls.log'), 'utf-8');
    // Remove was NOT called because add failed.
    expect(log).not.toMatch(/gbrain sources remove/);
  });
});

describe('v1.27.0.0 migration — CLAUDE.md block field rewrite', () => {
  test('rewrites "- Memory sync:" → "- Artifacts sync:" in CLAUDE.md', () => {
    fs.writeFileSync(
      path.join(tmpHome, '.gstack-brain-remote.txt'),
      'https://github.com/testuser/gstack-brain-testuser\n'
    );
    const claudeMd = `# Project notes

## GBrain Configuration (configured by /setup-gbrain)
- Engine: pglite
- Memory sync: full
- Current repo policy: read-write
`;
    fs.writeFileSync(path.join(tmpHome, 'CLAUDE.md'), claudeMd);
    makeFakeGh({});

    const r = run();
    expect(r.code).toBe(0);
    const updated = fs.readFileSync(path.join(tmpHome, 'CLAUDE.md'), 'utf-8');
    expect(updated).toContain('- Artifacts sync: full');
    expect(updated).not.toContain('- Memory sync:');
  });
});

describe('v1.27.0.0 migration — custom brain repo names', () => {
  const migrations = () => path.join(tmpHome, '.gstack/.migrations');
  const ghCalls = () => {
    const log = path.join(fakeBinDir, 'gh-calls.log');
    return fs.existsSync(log) ? fs.readFileSync(log, 'utf-8') : '';
  };

  beforeEach(() => {
    makeFakeGh({ renameSucceeds: false });
  });

  for (const url of [
    'https://github.com/testuser/gstack-brain',
    'https://github.com/testuser/gstack-brain/',
    'https://github.com/testuser/my-notes.git',
    'https://github.com/testuser/my-notes.git/',
    'git@github.com:testuser/my-notes.git',
    'ssh://git@github.com:22/testuser/my-notes.git',
    'ssh://git@ssh.github.com:443/testuser/my-notes.git',
    'https://github.com/testuser/gstack-brain-testuser-v2',
  ]) {
    test(`${url}: skips impossible rename, completes migration, keeps remote URL`, () => {
      fs.writeFileSync(path.join(tmpHome, '.gstack-brain-remote.txt'), `${url}\n`);
      const r = run();
      expect(r.code).toBe(0);
      expect(r.stderr).toContain('nothing to rename');
      expect(ghCalls()).toBe('');
      expect(fs.readFileSync(path.join(tmpHome, '.gstack-artifacts-remote.txt'), 'utf-8').trim()).toBe(url);
      expect(fs.existsSync(path.join(migrations(), 'v1.27.0.0.done'))).toBe(true);
      expect(fs.existsSync(path.join(migrations(), 'v1.27.0.0.journal'))).toBe(false);
    });
  }

  test('custom repo URL with CRLF completes without renaming', () => {
    const url = 'https://github.com/testuser/custom-brain.git';
    fs.writeFileSync(path.join(tmpHome, '.gstack-brain-remote.txt'), `${url}\r\n`);
    const r = run();
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('nothing to rename');
    expect(ghCalls()).toBe('');
    expect(fs.existsSync(path.join(migrations(), 'v1.27.0.0.done'))).toBe(true);
  });

  test('install left pending by an earlier failed run completes unattended without ASSUME_YES', () => {
    fs.mkdirSync(migrations(), { recursive: true });
    fs.writeFileSync(
      path.join(migrations(), 'v1.27.0.0.journal'),
      'remote_txt_renamed\nconfig_key_renamed\nclaude_md_block_rewritten\nsources_swapped\n'
    );
    fs.writeFileSync(
      path.join(tmpHome, '.gstack-artifacts-remote.txt'),
      'https://github.com/testuser/gstack-brain\n'
    );
    const r = run({ GSTACK_MIGRATE_ASSUME_YES: '0' });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('nothing to rename');
    expect(ghCalls()).toBe('');
    expect(fs.existsSync(path.join(migrations(), 'v1.27.0.0.done'))).toBe(true);
    expect(fs.existsSync(path.join(migrations(), 'v1.27.0.0.journal'))).toBe(false);
  });

  test('empty legacy remote file falls back to migrated remote file for custom name check', () => {
    fs.mkdirSync(migrations(), { recursive: true });
    fs.writeFileSync(
      path.join(migrations(), 'v1.27.0.0.journal'),
      'remote_txt_renamed\nconfig_key_renamed\nclaude_md_block_rewritten\nsources_swapped\n'
    );
    fs.writeFileSync(path.join(tmpHome, '.gstack-brain-remote.txt'), '');
    fs.writeFileSync(
      path.join(tmpHome, '.gstack-artifacts-remote.txt'),
      'https://github.com/testuser/custom-brain\n'
    );
    const r = run({ GSTACK_MIGRATE_ASSUME_YES: '0' });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('nothing to rename');
    expect(ghCalls()).toBe('');
  });

  for (const [url, expected] of [
    [
      'https://github.com/testuser/gstack-brain-testuser.git',
      'https://github.com/testuser/gstack-artifacts-testuser.git',
    ],
    [
      'https://github.com/testuser/GStack-Brain-TestUser.git',
      'https://github.com/testuser/gstack-artifacts-testuser.git',
    ],
    [
      'ssh://git@github.com:22/testuser/gstack-brain-testuser.git',
      'ssh://git@github.com:22/testuser/gstack-artifacts-testuser.git',
    ],
    [
      'ssh://git@ssh.github.com:443/testuser/gstack-brain-testuser.git',
      'ssh://git@ssh.github.com:443/testuser/gstack-artifacts-testuser.git',
    ],
  ] as const) {
    test(`default repo name (${url}) still renames and rewrites remote URL`, () => {
      makeFakeGh({});
      fs.writeFileSync(path.join(tmpHome, '.gstack-brain-remote.txt'), `${url}\n`);
      const r = run();
      expect(r.code).toBe(0);
      expect(ghCalls()).toMatch(/gh repo rename gstack-artifacts-testuser --repo testuser\/gstack-brain-testuser --yes/);
      expect(r.stderr).not.toContain('nothing to rename');
      expect(fs.readFileSync(path.join(tmpHome, '.gstack-artifacts-remote.txt'), 'utf-8').trim()).toBe(expected);
    });
  }

  for (const url of [
    'https://github.com.enterprise.example/testuser/gstack-brain-testuser',
    'https://evil.example/github.com/testuser/gstack-brain-testuser',
    'https://mirror.example?upstream=git@github.com:testuser/gstack-brain-testuser',
    'https://mirror.example#git@github.com:testuser/gstack-brain-testuser',
    'git@github.com-work:testuser/gstack-brain-testuser.git',
    'git@github.com-work:testuser/my-notes.git',
  ]) {
    test(`non-github.com host or unverified alias (${url}) never invokes gh and keeps remote URL`, () => {
      makeFakeGh({});
      fs.writeFileSync(path.join(tmpHome, '.gstack-brain-remote.txt'), `${url}\n`);
      const r = run();
      expect(r.code).toBe(0);
      expect(r.stderr).toContain('unknown host');
      expect(ghCalls()).toBe('');
      expect(fs.readFileSync(path.join(tmpHome, '.gstack-artifacts-remote.txt'), 'utf-8').trim()).toBe(url);
      expect(fs.existsSync(path.join(migrations(), 'v1.27.0.0.done'))).toBe(true);
    });
  }

  test('malformed github.com URL without repo segment skips rename and never invokes gh', () => {
    makeFakeGh({});
    fs.writeFileSync(path.join(tmpHome, '.gstack-brain-remote.txt'), 'https://github.com/testuser\n');
    const r = run();
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('could not determine repo name');
    expect(ghCalls()).toBe('');
    expect(fs.existsSync(path.join(migrations(), 'v1.27.0.0.done'))).toBe(true);
  });

  test('interrupted run between step 1 and step 2 still rewrites mixed-case default remote URL', () => {
    fs.mkdirSync(migrations(), { recursive: true });
    fs.writeFileSync(
      path.join(migrations(), 'v1.27.0.0.journal'),
      'gh_repo_renamed\ngh_repo_rename_verified\n'
    );
    fs.writeFileSync(
      path.join(tmpHome, '.gstack-brain-remote.txt'),
      'https://github.com/testuser/GStack-Brain-TestUser.git\n'
    );
    const r = run({ GSTACK_MIGRATE_ASSUME_YES: '0' });
    expect(r.code).toBe(0);
    expect(ghCalls()).toBe('');
    expect(fs.readFileSync(path.join(tmpHome, '.gstack-artifacts-remote.txt'), 'utf-8').trim()).toBe(
      'https://github.com/testuser/gstack-artifacts-testuser.git'
    );
  });
});
