import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { canRevokeReads } from './helpers/fs-caps';
import { gsResolveCallerPath } from '../bin/gstack-settings-hook-core';

const hook = path.resolve(import.meta.dir, '../bin/gstack-settings-hook');
let root: string;
let target: string;
let settings: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-link-')));
  fs.mkdirSync(path.join(root, 'config'));
  fs.mkdirSync(path.join(root, 'dotfiles'));
  target = path.join(root, 'dotfiles/settings.json');
  settings = path.join(root, 'config/settings.json');
  fs.writeFileSync(target, '{"theme":"dark","hooks":{}}\n', { mode: 0o600 });
  fs.symlinkSync('../dotfiles/settings.json', settings);
  expect(fs.realpathSync(settings)).toBe(target);
  expect(target.startsWith(root + path.sep)).toBe(true);
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function env(file = settings) {
  return { ...process.env, HOME: root, GSTACK_HOME: path.join(root, 'state'), GSTACK_SETTINGS_FILE: file };
}

function addArgs(source = 'link-test') {
  return ['add-event', '--event', 'PostToolUse', '--command', '/fixture/hook', '--source', source];
}

function run(args: string[], file = settings) {
  return spawnSync('bash', [hook, ...args], { env: env(file), encoding: 'utf8', timeout: 10_000 });
}

function runWithRealpathFailure(args: string[], code: string, afterTemp = false) {
  const fakeBin = path.join(root, 'bin');
  const preload = path.join(root, 'realpath-permission.ts');
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(preload, `const fs = require('fs');
const original = fs.realpathSync;
fs.realpathSync = (file, ...args) => {
  if (String(file) === process.env.GSTACK_SETTINGS_INPUT && (!${afterTemp} || (process.env.GSTACK_TMP_PATH && fs.existsSync(process.env.GSTACK_TMP_PATH)))) {
    throw Object.assign(new Error('synthetic realpath permission failure'), { code: ${JSON.stringify(code)} });
  }
  return original(file, ...args);
};
`);
  fs.writeFileSync(path.join(fakeBin, 'bun'), '#!/bin/sh\nexec "$ACTUAL_BUN" --preload "$FS_PROBE" "$@"\n', { mode: 0o755 });
  return spawnSync('bash', [hook, ...args], {
    env: { ...env(), PATH: fakeBin + path.delimiter + process.env.PATH, ACTUAL_BUN: process.execPath, FS_PROBE: preload },
    encoding: 'utf8', timeout: 10_000,
  });
}

describe('settings hook preserves the resolved settings target', () => {
  test('add, ensure and remove preserve the link, real target and private mode', () => {
    const add = run(addArgs());
    expect(add.status, add.stderr).toBe(0);
    expect(fs.lstatSync(settings).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(settings)).toBe('../dotfiles/settings.json');
    expect(JSON.parse(fs.readFileSync(target, 'utf8')).hooks.PostToolUse[0]._gstack_source).toBe('link-test');
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    const before = fs.readFileSync(target, 'utf8');
    const ensure = run(['ensure-event', ...addArgs().slice(1)]);
    expect(ensure.status, ensure.stderr).toBe(0);
    expect(fs.readFileSync(target, 'utf8')).toBe(before);
    const remove = run(['remove-source', '--source', 'link-test']);
    expect(remove.status, remove.stderr).toBe(0);
    expect(fs.lstatSync(settings).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(target, 'utf8')).theme).toBe('dark');
    expect(fs.readFileSync(target, 'utf8')).not.toContain('link-test');
  });

  test('backup and rollback are siblings of the real target, not the link', () => {
    const original = fs.readFileSync(target, 'utf8');
    const add = run(addArgs());
    expect(add.status, add.stderr).toBe(0);
    expect(fs.existsSync(target + '.bak-latest')).toBe(true);
    expect(fs.existsSync(settings + '.bak-latest')).toBe(false);
    const rollback = run(['rollback']);
    expect(rollback.status, rollback.stderr).toBe(0);
    expect(fs.lstatSync(settings).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toBe(original);
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
  });

  test('different aliases contend for the same target lock', () => {
    fs.mkdirSync(target + '.lock');
    fs.writeFileSync(target + '.lock/owner', 'fixture-owner');
    const result = spawnSync('bash', [hook, ...addArgs()], {
      env: { ...env(), GSTACK_SETTINGS_LOCK_TIMEOUT_MS: '100' },
      encoding: 'utf8', timeout: 10_000,
    });
    expect(result.status).toBe(5);
    expect(result.stderr).toContain('could not acquire lock');
    expect(fs.lstatSync(settings).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).not.toContain('link-test');
    expect(fs.existsSync(settings + '.lock')).toBe(false);
  });

  // Ubicloud run 21: a contender's lock released between this writer's failed
  // mkdir and its existence check, and the writer dropped its mutation (exit 5).
  test.each([
    ['a lock released between mkdir and the check is retried', 'once', 0],
    ['a lock that can never be created still fails fast', 'always', 5],
  ] as const)('%s', (_name, failures, status) => {
    const bin = path.join(root, 'bin-vanish');
    fs.mkdirSync(bin);
    const realMkdir = spawnSync('which', ['mkdir'], { encoding: 'utf8', timeout: 5_000 }).stdout.trim();
    expect(realMkdir).not.toBe('');
    fs.writeFileSync(path.join(bin, 'mkdir'), [
      '#!/bin/bash',
      'if [ "$1" = "$LOCK_EXPECTED" ]; then',
      '  if [ "$LOCK_FAILS" = always ] || [ ! -e "$LOCK_MARK" ]; then : > "$LOCK_MARK"; exit 1; fi',
      'fi',
      'exec "$REAL_MKDIR" "$@"',
    ].join('\n') + '\n', { mode: 0o755 });
    const result = spawnSync('bash', [hook, ...addArgs()], {
      env: { ...env(), PATH: `${bin}:${process.env.PATH}`, LOCK_EXPECTED: target + '.lock', LOCK_FAILS: failures,
        LOCK_MARK: path.join(root, 'lock-failed-once'), REAL_MKDIR: realMkdir, GSTACK_SETTINGS_LOCK_TIMEOUT_MS: '2000' },
      encoding: 'utf8', timeout: 10_000,
    });
    expect(result.status, result.stderr).toBe(status);
    const stored = fs.readFileSync(target, 'utf8');
    if (status === 0) expect(JSON.parse(stored).hooks.PostToolUse[0]._gstack_source).toBe('link-test');
    else {
      expect(result.stderr).toContain('cannot create lock');
      expect(stored).not.toContain('link-test');
    }
    expect(fs.existsSync(target + '.lock')).toBe(false);
  });

  test('dangling and cyclic links are rejected without replacing them', () => {
    fs.unlinkSync(target);
    const dangling = run(addArgs());
    expect(dangling.status).not.toBe(0);
    expect(fs.lstatSync(settings).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(target)).toBe(false);
    fs.symlinkSync('../config/settings.json', target);
    const cyclic = run(addArgs());
    expect(cyclic.status).not.toBe(0);
    expect(fs.lstatSync(settings).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
  });

  test('malformed linked settings stay unchanged', () => {
    fs.writeFileSync(target, '{not json');
    const result = run(addArgs());
    expect(result.status).toBe(3);
    expect(fs.lstatSync(settings).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toBe('{not json');
  });

  test('a missing ordinary settings file can still be created', () => {
    const fresh = path.join(root, 'config/fresh.json');
    const result = run(addArgs(), fresh);
    expect(result.status, result.stderr).toBe(0);
    expect(fs.lstatSync(fresh).isFile()).toBe(true);
    expect(JSON.parse(fs.readFileSync(fresh, 'utf8')).hooks.PostToolUse).toHaveLength(1);
    expect(fs.statSync(fresh).mode & 0o777).toBe(0o600);
  });

  test('read-only commands and absent-parent no-ops do not create files', () => {
    expect(run(addArgs()).status).toBe(0);
    const original = fs.readFileSync(target, 'utf8');
    const siblings = fs.readdirSync(path.dirname(target));
    expect(run(['list-sources']).stdout).toContain('link-test');
    expect(run(['list-items', '--event', 'PostToolUse']).stdout).toContain('/fixture/hook');
    expect(run(['diff-event', ...addArgs().slice(1)]).status).toBe(0);
    expect(fs.readFileSync(target, 'utf8')).toBe(original);
    expect(fs.readdirSync(path.dirname(target))).toEqual(siblings);
    expect(fs.lstatSync(settings).isSymbolicLink()).toBe(true);
    const missing = path.join(root, 'absent/config/settings.json');
    expect(run(['list-sources'], missing).status).toBe(0);
    expect(run(['remove-source', '--source', 'link-test'], missing).status).toBe(0);
    expect(fs.existsSync(path.join(root, 'absent'))).toBe(false);
  });

  test('legacy add, remove and prune-stale use the real target', () => {
    const command = path.join(root, 'missing/bin/gstack-session-update');
    expect(run(['add', command]).status).toBe(0);
    expect(fs.readFileSync(target, 'utf8')).toContain(command);
    expect(run(['remove', command]).status).toBe(0);
    expect(fs.readFileSync(target, 'utf8')).not.toContain(command);
    expect(run(['add', command]).status).toBe(0);
    expect(run(['prune-stale']).status).toBe(0);
    expect(fs.readFileSync(target, 'utf8')).not.toContain(command);
    expect(fs.lstatSync(settings).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(target, 'utf8')).theme).toBe('dark');
  });

  test.skipIf(!canRevokeReads())('an unreadable linked target stays untouched', () => {
    const original = fs.readFileSync(target, 'utf8');
    fs.chmodSync(target, 0o000);
    try {
      const result = run(addArgs());
      expect(result.status, result.stderr).toBe(3);
      expect(result.stderr).toContain('cannot read');
      expect(fs.lstatSync(settings).isSymbolicLink()).toBe(true);
      expect(fs.readdirSync(path.dirname(target))).toEqual(['settings.json']);
    } finally {
      fs.chmodSync(target, 0o600);
    }
    expect(fs.readFileSync(target, 'utf8')).toBe(original);
  });

  for (const code of ['EACCES', 'EPERM']) {
    test(`a ${code} realpath failure keeps the unreadable-settings exit contract`, () => {
      const original = fs.readFileSync(target, 'utf8');
      const result = runWithRealpathFailure(addArgs(), code);
      expect(result.status, result.stderr).toBe(3);
      expect(result.stderr).toContain('cannot read');
      expect(fs.lstatSync(settings).isSymbolicLink()).toBe(true);
      expect(fs.readdirSync(path.dirname(target))).toEqual(['settings.json']);
      expect(fs.readFileSync(target, 'utf8')).toBe(original);
    });
  }

  for (const action of ['add-event', 'rollback']) {
    test(`a late permission failure during ${action} removes its temporary settings copy`, () => {
      if (action === 'rollback') expect(run(addArgs()).status).toBe(0);
      const original = fs.readFileSync(target, 'utf8');
      const result = runWithRealpathFailure(action === 'rollback' ? ['rollback'] : addArgs(), 'EACCES', true);
      expect(result.status, result.stderr).toBe(3);
      expect(result.stderr).toContain('cannot read');
      expect(fs.lstatSync(settings).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(target, 'utf8')).toBe(original);
      expect(fs.readdirSync(path.dirname(target)).filter(name => name.startsWith('settings.json.tmp.'))).toEqual([]);
    });
  }

  test('concurrent writes through file and directory aliases both survive', async () => {
    const directoryAlias = path.join(root, 'linked-directory');
    fs.symlinkSync('dotfiles', directoryAlias);
    const directorySettings = path.join(directoryAlias, 'settings.json');
    expect(fs.realpathSync(directorySettings)).toBe(target);
    const first = Bun.spawn(['bash', hook, ...addArgs()], { env: env(), stdout: 'pipe', stderr: 'pipe' });
    const second = Bun.spawn(['bash', hook, 'add-event', '--event', 'Stop', '--command', '/fixture/stop', '--source', 'second-source'], {
      env: env(directorySettings), stdout: 'pipe', stderr: 'pipe',
    });
    try {
      const statuses = await Promise.all([first.exited, second.exited]);
      expect(statuses).toEqual([0, 0]);
      const stored = JSON.parse(fs.readFileSync(target, 'utf8'));
      expect(stored.hooks.PostToolUse[0]._gstack_source).toBe('link-test');
      expect(stored.hooks.Stop[0]._gstack_source).toBe('second-source');
      expect(fs.lstatSync(settings).isSymbolicLink()).toBe(true);
      expect(fs.lstatSync(directoryAlias).isSymbolicLink()).toBe(true);
    } finally {
      if (first.exitCode === null) first.kill();
      if (second.exitCode === null) second.kill();
      await Promise.all([first.exited, second.exited]);
    }
  });

  test('a link retargeted while waiting for its lock cannot mutate either target', async () => {
    const other = path.join(root, 'dotfiles/other.json');
    const original = fs.readFileSync(target, 'utf8');
    fs.writeFileSync(other, original);
    fs.mkdirSync(target + '.lock');
    fs.writeFileSync(target + '.lock/owner', 'fixture-owner');
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    // The writer is seen waiting when it reads the held lock's age (gstack_lock_take never runs mkdir on a held lock).
    const realStat = spawnSync('which', ['stat'], { encoding: 'utf8', timeout: 5_000 }).stdout.trim();
    expect(realStat).not.toBe('');
    const observed = path.join(root, 'lock-observed');
    fs.writeFileSync(path.join(bin, 'stat'), '#!/bin/bash\nif [ "${@: -1}" = "$LOCK_EXPECTED" ]; then printf seen > "$LOCK_OBSERVED"; fi\nexec "$REAL_STAT" "$@"\n', { mode: 0o755 });
    const child = spawn('bash', [hook, ...addArgs()], {
      env: { ...env(), PATH: `${bin}:${process.env.PATH}`, LOCK_EXPECTED: target + '.lock', LOCK_OBSERVED: observed, REAL_STAT: realStat },
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 5_000,
    });
    let stderr = '';
    child.stdout.resume();
    child.stderr.on('data', data => { stderr += data; });
    const finished = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    try {
      const deadline = Date.now() + 2_000;
      while (!fs.existsSync(observed) && Date.now() < deadline) await Bun.sleep(10);
      expect(fs.existsSync(observed)).toBe(true);
      fs.unlinkSync(settings);
      fs.symlinkSync('../dotfiles/other.json', settings);
      expect(fs.realpathSync(settings)).toBe(other);
      fs.rmSync(target + '.lock', { recursive: true });
      expect(await finished, stderr).not.toBe(0);
      expect(fs.readFileSync(target, 'utf8')).toBe(original);
      expect(fs.readFileSync(other, 'utf8')).toBe(original);
      expect(fs.lstatSync(settings).isSymbolicLink()).toBe(true);
    } finally {
      if (child.exitCode === null) child.kill();
      await finished;
    }
  });

  test('symlinked gstack-settings-hook resolves sibling runner, lock, and config helpers on mutations', () => {
    const linkDir = path.join(root, 'symlink-bin');
    fs.mkdirSync(linkDir, { recursive: true });
    // Place decoy runner and gstack-lab-env.sh beside the symlink to prove the loop
    // follows the symlink all the way to the target before sourcing any sibling helper.
    const labMarker = path.join(root, 'decoy-lab-sourced');
    fs.writeFileSync(path.join(linkDir, 'gstack-settings-hook-runner.ts'), 'throw new Error("decoy runner");\n');
    fs.writeFileSync(
      path.join(linkDir, 'gstack-lab-env.sh'),
      `printf decoy > ${JSON.stringify(labMarker)}\ngstack_lab_active() { return 1; }\n`,
    );
    const hookLink = path.join(linkDir, 'gstack-settings-hook');
    fs.symlinkSync(hook, hookLink);

    const claudeSettings = path.join(root, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(claudeSettings), { recursive: true });
    fs.writeFileSync(claudeSettings, '{}\n');
    const labRefused = spawnSync(
      'bash',
      [hookLink, 'add-event', '--event', 'Stop', '--command', '/x/hosts/claude/hooks/timeline-stop-hook', '--source', 'gstack-timeline-stop'],
      { env: { ...env(claudeSettings), GSTACK_LAB_ACTIVE: '1' }, encoding: 'utf8', timeout: 15_000 },
    );
    expect(labRefused.status, `labRefused stderr=${labRefused.stderr}`).toBe(3);
    expect(fs.existsSync(labMarker)).toBe(false);

    const add = spawnSync(
      'bash',
      [hookLink, 'add-event', '--event', 'Stop', '--command', '/x/hosts/claude/hooks/timeline-stop-hook', '--source', 'gstack-timeline-stop'],
      { env: env(), encoding: 'utf8', timeout: 15_000 },
    );
    expect(add.status, `stdout=${add.stdout}\nstderr=${add.stderr}`).toBe(0);
    const afterAdd = JSON.parse(fs.readFileSync(target, 'utf8'));
    expect(afterAdd.hooks.Stop).toHaveLength(1);

    // Seed a live plan-tune hook matching KNOWN_HOOKS['question-log-hook'] and opt out
    // via gstack-config in GSTACK_STATE_ROOT; prune-stale --repoint must resolve sibling
    // gstack-config from the symlink target dir, then repoint once opt-out is cleared.
    const oldRoot = path.join(root, 'old-root');
    const newRoot = path.join(root, 'new-root');
    const liveHook = path.join(oldRoot, 'hosts/claude/hooks/question-log-hook');
    const newHook = path.join(newRoot, 'hosts/claude/hooks/question-log-hook');
    fs.mkdirSync(path.dirname(liveHook), { recursive: true });
    fs.mkdirSync(path.dirname(newHook), { recursive: true });
    fs.writeFileSync(liveHook, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(newHook, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const stateRoot = path.join(root, 'state');
    fs.mkdirSync(stateRoot, { recursive: true });
    fs.writeFileSync(path.join(stateRoot, 'config.yaml'), 'plan_tune_hooks: no\n');

    const ptMatcher = '(AskUserQuestion|mcp__.*__AskUserQuestion)';
    const ptAdd = spawnSync(
      'bash',
      [hookLink, 'add-event', '--event', 'PostToolUse', '--matcher', ptMatcher, '--command', liveHook, '--source', 'plan-tune-cathedral'],
      { env: { ...env(), GSTACK_STATE_ROOT: stateRoot }, encoding: 'utf8', timeout: 15_000 },
    );
    expect(ptAdd.status, `stdout=${ptAdd.stdout}\nstderr=${ptAdd.stderr}`).toBe(0);

    const pruneOptOut = spawnSync(
      'bash',
      [hookLink, 'prune-stale', '--repoint', newRoot],
      { env: { ...env(), GSTACK_STATE_ROOT: stateRoot }, encoding: 'utf8', timeout: 15_000 },
    );
    expect(pruneOptOut.status, `stdout=${pruneOptOut.stdout}\nstderr=${pruneOptOut.stderr}`).toBe(0);
    const afterOptOut = JSON.parse(fs.readFileSync(target, 'utf8'));
    expect(afterOptOut.hooks.PostToolUse[0].hooks[0].command).toBe(liveHook);

    // Positive control: clearing the opt-out repoints the same hook to newHook.
    fs.writeFileSync(path.join(stateRoot, 'config.yaml'), 'plan_tune_hooks: yes\n');
    const pruneEnabled = spawnSync(
      'bash',
      [hookLink, 'prune-stale', '--repoint', newRoot],
      { env: { ...env(), GSTACK_STATE_ROOT: stateRoot }, encoding: 'utf8', timeout: 15_000 },
    );
    expect(pruneEnabled.status, `stdout=${pruneEnabled.stdout}\nstderr=${pruneEnabled.stderr}`).toBe(0);
    const afterEnabled = JSON.parse(fs.readFileSync(target, 'utf8'));
    expect(afterEnabled.hooks.PostToolUse[0].hooks[0].command).toBe(newHook);
  });

  test('relative symlink hop inside a symlinked directory resolves physically past decoy sibling bin', () => {
    const realRoot = path.join(root, 'real');
    const realBin = path.join(realRoot, 'bin');
    const realSub = path.join(realRoot, 'sub');
    fs.mkdirSync(realBin, { recursive: true });
    fs.mkdirSync(realSub, { recursive: true });
    for (const f of ['gstack-settings-hook', 'gstack-settings-hook-runner.ts', 'gstack-settings-hook-core.ts', 'gstack-lock.sh']) {
      fs.copyFileSync(path.join(path.dirname(hook), f), path.join(realBin, f));
    }
    fs.chmodSync(path.join(realBin, 'gstack-settings-hook'), 0o755);
    fs.symlinkSync('../bin/gstack-settings-hook', path.join(realSub, 'gstack-settings-hook'));

    const aliasParent = path.join(root, 'a', 'b');
    fs.mkdirSync(path.join(aliasParent, 'bin'), { recursive: true }); // decoy sibling bin without runner
    fs.symlinkSync(realSub, path.join(aliasParent, 'sub'));

    const r = spawnSync('bash', [path.join(aliasParent, 'sub', 'gstack-settings-hook'), 'list-sources'], {
      env: env(),
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(r.status, `stdout=${r.stdout}\nstderr=${r.stderr}`).toBe(0);

    // Direct invocation traversing '..' across a symlinked directory (_sh_hops == 0)
    // must still resolve _SH_BIN_DIR physically instead of landing in the decoy bin.
    const dotdot = spawnSync('bash', [`${aliasParent}/sub/../bin/gstack-settings-hook`, 'list-sources'], {
      env: env(),
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(dotdot.status, `dotdot stdout=${dotdot.stdout}\nstderr=${dotdot.stderr}`).toBe(0);
  });

  test('symlinked cwd resolves relative settings, Codex config clash, trust-status, and prune-stale physically', () => {
    const realParent = path.join(root, 'real-parent');
    const realSub = path.join(realParent, 'sub');
    const realSibling = path.join(realParent, 'sibling');
    const decoySibling = path.join(root, 'sibling');
    fs.mkdirSync(realSub, { recursive: true });
    fs.mkdirSync(realSibling, { recursive: true });
    fs.mkdirSync(decoySibling, { recursive: true });
    const cwdLink = path.join(root, 'cwd-link');
    fs.symlinkSync(realSub, cwdLink);

    // Invoke via a subshell `cd -L` so bash's logical $PWD is cwdLink while physical pwd -P is realSub.
    const runFromLogicalLink = (scriptArgs: string[], extraEnv: Record<string, string>) => {
      const cleanEnv: NodeJS.ProcessEnv = { ...env() };
      delete cleanEnv.CODEX_HOME;
      delete cleanEnv.GSTACK_CODEX_CONFIG;
      delete cleanEnv.GSTACK_HOOKS_FORMAT;
      Object.assign(cleanEnv, extraEnv);
      return spawnSync(
        'bash',
        ['-c', 'cd -L "$1" && shift && bash "$@"', '_', cwdLink, hook, ...scriptArgs],
        { env: cleanEnv, encoding: 'utf8', timeout: 15_000 },
      );
    };

    // 1. Relative settings path with '..' writes to real-parent/sibling, never decoy root/sibling.
    const realSettings = path.join(realSibling, 'settings.json');
    fs.writeFileSync(realSettings, '{}\n');
    const liveRelHook = path.join(realSibling, 'hosts/claude/hooks/timeline-stop-hook');
    fs.mkdirSync(path.dirname(liveRelHook), { recursive: true });
    fs.writeFileSync(liveRelHook, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const addRel = runFromLogicalLink(
      ['ensure-event', '--event', 'Stop', '--command', '../sibling/hosts/claude/hooks/timeline-stop-hook', '--source', 'gstack-timeline-stop'],
      { GSTACK_SETTINGS_FILE: '../sibling/settings.json' },
    );
    expect(addRel.status, `addRel stderr=${addRel.stderr}`).toBe(0);
    expect(JSON.parse(fs.readFileSync(realSettings, 'utf8')).hooks.Stop).toHaveLength(1);
    expect(fs.existsSync(path.join(decoySibling, 'settings.json'))).toBe(false);

    // 2. prune-stale preserves the live relative hook resolved physically from realSub.
    const pruneRel = runFromLogicalLink(['prune-stale'], { GSTACK_SETTINGS_FILE: '../sibling/settings.json' });
    expect(pruneRel.status, `pruneRel stderr=${pruneRel.stderr}`).toBe(0);
    expect(JSON.parse(fs.readFileSync(realSettings, 'utf8')).hooks.Stop).toHaveLength(1);

    // 3. Codex clash detection resolves relative GSTACK_CODEX_CONFIG physically (exit 3, not fail-open exit 0).
    const codexHooks = path.join(realSub, 'hooks.json');
    const codexCmd = path.join(realSibling, 'hosts/codex/hooks/codex-skill-route-hook');
    fs.writeFileSync(codexHooks, '{}\n');
    fs.writeFileSync(
      path.join(realSibling, 'config.toml'),
      `[[hooks.UserPromptSubmit]]\n[[hooks.UserPromptSubmit.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(codexCmd)}\n`,
    );
    const clash = runFromLogicalLink(
      ['ensure-event', '--event', 'UserPromptSubmit', '--command', codexCmd, '--source', 'gstack-skill-route'],
      { GSTACK_HOOKS_FORMAT: 'codex', GSTACK_SETTINGS_FILE: './hooks.json', GSTACK_CODEX_CONFIG: '../sibling/config.toml' },
    );
    expect(clash.status, `clash stdout=${clash.stdout}\nstderr=${clash.stderr}`).toBe(3);

    // 4. trust-status with CODEX_HOME unset keys on physical cwd path for './hooks.json'.
    fs.writeFileSync(
      codexHooks,
      JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: codexCmd }] }] } }) + '\n',
    );
    fs.writeFileSync(
      path.join(realSub, 'config.toml'),
      `[hooks.state.${JSON.stringify(`${codexHooks}:user_prompt_submit:0:0`)}]\ntrusted_hash = "abc123"\n`,
    );
    const trust = runFromLogicalLink(
      ['trust-status'],
      { GSTACK_HOOKS_FORMAT: 'codex', GSTACK_SETTINGS_FILE: './hooks.json' },
    );
    expect(trust.status, `trust stderr=${trust.stderr}`).toBe(0);
    expect(trust.stdout.trim()).toBe('gstack-skill-route\tUserPromptSubmit\ttrusted');
  });

  test('relative and absolute symlink/.. and trailing-slash paths preserve kernel semantics for Codex clash and prune-stale', () => {
    const work = path.join(root, 'kernel-paths');
    const nested = path.join(work, 'sub', 'nested');
    fs.mkdirSync(nested, { recursive: true });
    const dirlink = path.join(work, 'dirlink');
    fs.symlinkSync(path.join('sub', 'nested'), dirlink);

    // 1. Relative GSTACK_CODEX_CONFIG="dirlink/../config.toml" resolves physically to sub/config.toml
    // (where a colliding gstack hook lives), NOT lexically to work/config.toml (which does not exist).
    const codexHooks = path.join(work, 'hooks.json');
    const codexCmd = path.join(work, 'hosts/codex/hooks/codex-skill-route-hook');
    fs.writeFileSync(codexHooks, '{}\n');
    fs.writeFileSync(
      path.join(work, 'sub', 'config.toml'),
      `[[hooks.UserPromptSubmit]]\n[[hooks.UserPromptSubmit.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(codexCmd)}\n`,
    );
    const cleanEnv: NodeJS.ProcessEnv = { ...env() };
    delete cleanEnv.CODEX_HOME;
    const clash = spawnSync(
      'bash',
      [hook, 'ensure-event', '--event', 'UserPromptSubmit', '--command', codexCmd, '--source', 'gstack-skill-route'],
      {
        cwd: work,
        env: { ...cleanEnv, GSTACK_HOOKS_FORMAT: 'codex', GSTACK_SETTINGS_FILE: codexHooks, GSTACK_CODEX_CONFIG: 'dirlink/../config.toml' },
        encoding: 'utf8',
        timeout: 15_000,
      },
    );
    expect(clash.status, `clash stdout=${clash.stdout}\nstderr=${clash.stderr}`).toBe(3);

    // 2. prune-stale: physical-only live hook via dirlink/.. survives; lexical-only dead hook via dirlink/..
    // and trailing-slash file path (ENOTDIR) are pruned for both relative and absolute commands.
    const subLive = path.join(work, 'sub', 'hosts/claude/hooks/skill-route-hook');
    const topLive = path.join(work, 'hosts/claude/hooks/timeline-stop-hook');
    fs.mkdirSync(path.dirname(subLive), { recursive: true });
    fs.mkdirSync(path.dirname(topLive), { recursive: true });
    fs.writeFileSync(subLive, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(topLive, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const pruneSettings = path.join(work, 'settings.json');
    const relPhysicalLive = 'dirlink/../hosts/claude/hooks/skill-route-hook';
    const absPhysicalLive = `${work}/dirlink/../hosts/claude/hooks/skill-route-hook`;
    const relLexicalOnly = 'dirlink/../hosts/claude/hooks/timeline-stop-hook';
    const relTrailingSlash = 'hosts/claude/hooks/timeline-stop-hook/';
    const absTrailingSlash = topLive + '/';
    fs.writeFileSync(
      pruneSettings,
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            { _gstack_source: 'gstack-skill-route', hooks: [{ type: 'command', command: relPhysicalLive }] },
            { _gstack_source: 'gstack-skill-route', hooks: [{ type: 'command', command: absPhysicalLive }] },
          ],
          Stop: [
            { _gstack_source: 'gstack-timeline-stop', hooks: [{ type: 'command', command: relLexicalOnly }] },
            { _gstack_source: 'gstack-timeline-stop', hooks: [{ type: 'command', command: relTrailingSlash }] },
            { _gstack_source: 'gstack-timeline-stop', hooks: [{ type: 'command', command: absTrailingSlash }] },
          ],
        },
      }) + '\n',
    );
    const pruned = spawnSync('bash', [hook, 'prune-stale'], {
      cwd: work,
      env: { ...cleanEnv, GSTACK_SETTINGS_FILE: pruneSettings },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(pruned.status, `pruned stderr=${pruned.stderr}`).toBe(0);
    const afterPrune = JSON.parse(fs.readFileSync(pruneSettings, 'utf8'));
    expect(afterPrune.hooks.UserPromptSubmit).toHaveLength(2);
    expect(afterPrune.hooks.Stop).toBeUndefined();
  });

  test('gsResolveCallerPath preserves Windows caller drive for root-relative and drive-relative paths without lexical collapse', () => {
    expect(gsResolveCallerPath('\\codex\\config.toml', 'win32', 'D:\\work\\repo')).toBe('D:\\codex\\config.toml');
    expect(gsResolveCallerPath('/codex/config.toml', 'win32', 'D:/work/repo')).toBe('D:/codex/config.toml');
    expect(gsResolveCallerPath('\\codex\\config.toml', 'win32', '\\\\srv\\share\\dir')).toBe('\\\\srv\\share\\codex\\config.toml');
    expect(gsResolveCallerPath('/d/codex/config.toml', 'win32', 'C:/work')).toBe('d:/codex/config.toml');
    expect(gsResolveCallerPath('D:\\dirlink\\..\\config.toml/', 'win32', 'C:\\work')).toBe('D:\\dirlink\\..\\config.toml/');
    expect(gsResolveCallerPath('d:dirlink\\..\\config.toml', 'win32', 'D:\\work\\repo')).toBe('D:\\work\\repo\\dirlink\\..\\config.toml');
    expect(gsResolveCallerPath('E:sub\\config.toml', 'win32', 'D:\\work\\repo')).toBe('E:sub\\config.toml');
    expect(gsResolveCallerPath('dirlink/../config.toml/', 'win32', '/d')).toBe('d:/dirlink/../config.toml/');
    expect(gsResolveCallerPath('dirlink/../config.toml/', 'linux', '/tmp/work')).toBe('/tmp/work/dirlink/../config.toml/');
    expect(gsResolveCallerPath('/abs/dirlink/../hook/', 'linux', '/tmp/work')).toBe('/abs/dirlink/../hook/');
    expect(gsResolveCallerPath('', 'win32', 'D:\\work')).toBe('');
    expect(gsResolveCallerPath('', 'linux', '/tmp/work')).toBe('');
  });

  test('gstack-settings-hook fails closed when symlink resolution cannot complete', () => {
    const linkDir = path.join(root, 'unresolved-link');
    const stubBin = path.join(root, 'stub-bin');
    fs.mkdirSync(linkDir, { recursive: true });
    fs.mkdirSync(stubBin, { recursive: true });
    fs.writeFileSync(path.join(stubBin, 'readlink'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const hookLink = path.join(linkDir, 'gstack-settings-hook');
    fs.symlinkSync(hook, hookLink);
    const r = spawnSync('bash', [hookLink, 'list-sources'], {
      env: { ...env(), PATH: `${stubBin}:${process.env.PATH}` },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('unable to resolve symlink');
  });
});
