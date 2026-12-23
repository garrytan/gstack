/**
 * End-to-end isolated tests for:
 *  1. bin/gstack-lab zero-eval experimental switcher (init, on/use, run, off/rollback,
 *     status, list, remove), fail-closed push locks, isolated ./setup --lab-mode,
 *     bundle init/reload, path/symlink/lock/platform safety, and the rollback invariant
 *     ("rolling back the tool must never roll back your work").
 *  2. bin/gstack-skill-start runtime lab provenance output (LAB_ACTIVE, TOOL_ROOT, TOOL_HEAD).
 *  3. All 4 narrow lab-channel fixes carried from PR 1:
 *     - bin/gstack-ship-queue positional formatResult('ship-queue', 'refused', 'none')
 *     - lib/ship-receipt.ts priorRunValidationErrors channel-filtered & channel-keyed grouping
 *     - lib/ship-receipt.ts sameRunRetry & placeReceipt cross-channel preservation
 *     - bin/gstack-pregate lab passPaths (pregate.lab.json + pregate-guards.lab.json) reuse
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { gstackLabMain, PUSH_LOCK_URL, renderLaunchEnv, renderRollbackEnv } from '../lib/gstack-lab';
import { LAB_ACTIVE_ENV, LAB_HEAD_ENV, stampToolProvenance } from '../lib/lab-provenance';
import { placeRunEntry, stopMarker } from '../lib/pr-review-history';
import { extractReceipt, orderReceipt, placeReceipt, receiptRuns } from '../lib/ship-receipt';
import { BASE_PREGATE, cleanup, commit, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/pregate-fixture';
import { gitArgvIn } from './helpers/scratch-repo';

const ROOT = path.resolve(import.meta.dir, '..');
const LAB_BIN = path.join(ROOT, 'bin', 'gstack-lab');
const SKILL_START_BIN = path.join(ROOT, 'bin', 'gstack-skill-start');
const SHIP_QUEUE_BIN = path.join(ROOT, 'bin', 'gstack-ship-queue');

const temps: string[] = [];
const fixtures: FixtureRepo[] = [];

afterEach(() => {
  while (fixtures.length) cleanup(fixtures.pop()!);
  while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function mustGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  const res = gitArgvIn(cwd, args, 20_000, env);
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr?.toString() ?? ''} ${res.stdout?.toString() ?? ''}`);
  }
  return (res.stdout?.toString() ?? '').trim();
}

function makeFakeStableGstack(baseDir: string): { stableDir: string; headSha: string; bareOrigin: string } {
  const bareOrigin = path.join(baseDir, 'origin.git');
  fs.mkdirSync(bareOrigin, { recursive: true });
  mustGit(bareOrigin, ['init', '--bare', '-b', 'main']);

  const stableDir = path.join(baseDir, 'stable-gstack');
  fs.mkdirSync(stableDir, { recursive: true });
  mustGit(stableDir, ['init', '-b', 'main']);
  fs.mkdirSync(path.join(stableDir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(stableDir, 'README.md'), 'gstack fixture\n');
  fs.writeFileSync(
    path.join(stableDir, 'bin', 'lab-probe'),
    '#!/usr/bin/env bash\necho "FROM_LAB_BIN=$GSTACK_LAB_ACTIVE"\n',
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(stableDir, 'bin', 'gstack-update-channel.sh'),
    '#!/usr/bin/env bash\necho main\n',
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(stableDir, 'setup'),
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'mkdir -p "$GSTACK_STATE_ROOT" "$GSTACK_CLAUDE_INSTALL_ROOT/gstack" "$CODEX_HOME/skills"',
      'echo "lab-setup-ok" > "$GSTACK_STATE_ROOT/setup-marker.txt"',
      'echo "claude-skill-ok" > "$GSTACK_CLAUDE_INSTALL_ROOT/gstack/SKILL.md"',
      'echo "codex-skill-ok" > "$CODEX_HOME/skills/MARKER.txt"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  mustGit(stableDir, ['add', '.']);
  mustGit(stableDir, ['commit', '-m', 'seed stable gstack']);
  mustGit(stableDir, ['remote', 'add', 'origin', bareOrigin]);
  mustGit(stableDir, ['push', '-u', 'origin', 'main']);
  const headSha = mustGit(stableDir, ['rev-parse', 'HEAD']);
  return { stableDir, headSha, bareOrigin };
}

function makeSandboxEnv(rootDir: string, stableDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const home = path.join(rootDir, 'home');
  const labsRoot = path.join(rootDir, 'labs');
  fs.mkdirSync(path.join(home, '.gstack'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gstack', 'installs.tsv'), 'stable-installs\n');
  fs.writeFileSync(path.join(home, '.gstack', 'config.yaml'), 'stable: true\n');
  fs.writeFileSync(path.join(home, '.gstack', '.last-setup-version'), '1.0.0-stable\n');
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{"stable":true}\n');
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'stable = true\n');

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: home,
    GSTACK_STABLE_ROOT: stableDir,
    GSTACK_LABS_ROOT: labsRoot,
    ...extra,
  };
  return env;
}

function runLab(args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
  return spawnSync('bun', ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', LAB_BIN, ...args], {
    cwd: cwd ?? ROOT,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
}

describe('bin/gstack-lab zero-eval experimental switcher', () => {
  test('init creates push-locked standalone clone, isolated setup, mode-0600 files, and leaves stable files untouched', () => {
    const tmp = mkTmp('gstack-lab-init-');
    const { stableDir, headSha } = makeFakeStableGstack(tmp);
    const env = makeSandboxEnv(tmp, stableDir);
    const home = env.HOME!;

    const res = runLab(['init', 'exp-alpha', '--host', 'auto', '--json'], env);
    expect(res.status).toBe(0);
    const data = JSON.parse(res.stdout);
    expect(data.ok).toBe(true);
    expect(data.name).toBe('exp-alpha');
    expect(data.branch).toBe('lab/exp-alpha');
    expect(data.head).toBe(headSha);
    expect(data.push_locked).toBe(true);
    expect(data.setup_ran).toBe(true);

    // Standalone clone, NOT a worktree (.git is a directory, not a file)
    expect(fs.lstatSync(path.join(data.repo, '.git')).isDirectory()).toBe(true);

    // Isolated setup populated lab directories only
    expect(fs.readFileSync(path.join(tmp, 'labs', 'exp-alpha', 'setup-state', 'setup-marker.txt'), 'utf8').trim()).toBe('lab-setup-ok');
    expect(fs.readFileSync(path.join(tmp, 'labs', 'exp-alpha', 'claude', 'skills', 'gstack', 'SKILL.md'), 'utf8').trim()).toBe('claude-skill-ok');
    expect(fs.readFileSync(path.join(tmp, 'labs', 'exp-alpha', 'codex', 'skills', 'MARKER.txt'), 'utf8').trim()).toBe('codex-skill-ok');

    // Stable $HOME/.gstack, $HOME/.claude, $HOME/.codex stay byte-for-byte untouched
    expect(fs.readFileSync(path.join(home, '.gstack', 'installs.tsv'), 'utf8')).toBe('stable-installs\n');
    expect(fs.readFileSync(path.join(home, '.gstack', 'config.yaml'), 'utf8')).toBe('stable: true\n');
    expect(fs.readFileSync(path.join(home, '.gstack', '.last-setup-version'), 'utf8')).toBe('1.0.0-stable\n');
    expect(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).toBe('{"stable":true}\n');
    expect(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8')).toBe('stable = true\n');

    // Mode-0600 launch & rollback files with zero eval
    const launchText = fs.readFileSync(data.launch_file, 'utf8');
    const rollbackText = fs.readFileSync(data.rollback_file, 'utf8');
    expect(fs.statSync(data.launch_file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(data.rollback_file).mode & 0o777).toBe(0o600);
    const execLines = (text: string) => text.split(/\r?\n/).filter(l => l.trim() && !l.trim().startsWith('#')).join('\n');
    expect(execLines(launchText)).not.toMatch(/\beval\b/);
    expect(execLines(rollbackText)).not.toMatch(/\beval\b/);

    // Push lock: both push URL and pre-push hook refuse pushes fail-closed
    const pushUrl = mustGit(data.repo, ['remote', 'get-url', '--push', 'origin']);
    expect(pushUrl).toBe(PUSH_LOCK_URL);
    const pushAttempt = gitArgvIn(data.repo, ['push', 'origin', 'HEAD'], 10_000, { ...env, GIT_TERMINAL_PROMPT: '0' });
    expect(pushAttempt.status).not.toBe(0);
    expect(`${pushAttempt.stderr?.toString() ?? ''}${pushAttempt.stdout?.toString() ?? ''}`).toContain('disabled.invalid');

    // Even if push URL were manually pointed at origin, pre-push hook still blocks
    mustGit(data.repo, ['remote', 'set-url', '--push', 'origin', stableDir]);
    const pushAttempt2 = gitArgvIn(data.repo, ['push', 'origin', 'HEAD:refs/heads/should-never-exist'], 10_000, { ...env, GIT_TERMINAL_PROMPT: '0' });
    expect(pushAttempt2.status).not.toBe(0);
    expect(`${pushAttempt2.stderr?.toString() ?? ''}`).toContain('push blocked');
  });

  test('on/use + dot-source launch.env + off/rollback restores prior shell env cleanly without touching user work', () => {
    const tmp = mkTmp('gstack-lab-on-off-');
    const { stableDir, headSha } = makeFakeStableGstack(tmp);
    const userWorkRepo = path.join(tmp, 'user-project');
    fs.mkdirSync(userWorkRepo, { recursive: true });
    mustGit(userWorkRepo, ['init', '-b', 'feat-work']);
    fs.writeFileSync(path.join(userWorkRepo, 'app.ts'), 'export const v = 1;\n');
    mustGit(userWorkRepo, ['add', 'app.ts']);
    mustGit(userWorkRepo, ['commit', '-m', 'user commit']);
    fs.writeFileSync(path.join(userWorkRepo, 'dirty.txt'), 'unsaved user edit\n');
    const userHeadBefore = mustGit(userWorkRepo, ['rev-parse', 'HEAD']);

    const env = makeSandboxEnv(tmp, stableDir, {
      GSTACK_CAPY_ROOT: '/prior/capy/root',
      CODEX_HOME: '/prior/codex/home',
      CLAUDE_CONFIG_DIR: '/prior/claude/config',
    });

    const onRes = runLab(['use', 'exp-shell', '--host', 'claude', '--json'], env, userWorkRepo);
    expect(onRes.status).toBe(0);
    const onData = JSON.parse(onRes.stdout);
    expect(onData.initialized).toBe(true);
    expect(onData.claude_config_isolated).toBe(false);

    const offRes = runLab(['rollback', 'exp-shell', '--json'], env, userWorkRepo);
    expect(offRes.status).toBe(0);
    const offData = JSON.parse(offRes.stdout);
    expect(offData.work_protected).toBe(true);

    // Dot-source launch.env, inspect active env, dot-source launch.env again (idempotent prev capture), then dot-source rollback.env
    const shellCheck = spawnSync(
      'bash',
      [
        '-c',
        [
          'set -euo pipefail',
          'ORIG_PATH="$PATH"',
          `. "${onData.launch_file}"`,
          'echo "ON_ACTIVE=${GSTACK_LAB_ACTIVE:-}"',
          'echo "ON_HEAD=${GSTACK_LAB_HEAD:-}"',
          'echo "ON_CAPY_ROOT=${GSTACK_CAPY_ROOT:-}"',
          'echo "ON_CODEX=${CODEX_HOME:-}"',
          'echo "ON_CLAUDE_CFG=${CLAUDE_CONFIG_DIR:-}"',
          'echo "ON_AUTO_UP=${GSTACK_CAPY_AUTO_UPGRADE:-}"',
          'echo "ON_SELF_UP=${GSTACK_CAPY_SELF_UPGRADE:-}"',
          'echo "ON_PROBE=$(lab-probe)"',
          // Re-sourcing launch.env must NOT clobber GSTACK_LAB_PREV_* snapshot
          `. "${onData.launch_file}"`,
          `. "${offData.rollback_file}"`,
          'echo "OFF_ACTIVE=${GSTACK_LAB_ACTIVE-UNSET}"',
          'echo "OFF_HEAD=${GSTACK_LAB_HEAD-UNSET}"',
          'echo "OFF_CAPY_ROOT=${GSTACK_CAPY_ROOT-UNSET}"',
          'echo "OFF_CODEX=${CODEX_HOME-UNSET}"',
          'echo "OFF_CLAUDE_CFG=${CLAUDE_CONFIG_DIR-UNSET}"',
          'echo "OFF_AUTO_UP=${GSTACK_CAPY_AUTO_UPGRADE-UNSET}"',
          'echo "OFF_SELF_UP=${GSTACK_CAPY_SELF_UPGRADE-UNSET}"',
          'if [ "$PATH" = "$ORIG_PATH" ]; then echo "OFF_PATH=RESTORED"; else echo "OFF_PATH=DRIFTED"; fi',
        ].join('\n'),
      ],
      { cwd: userWorkRepo, env, encoding: 'utf8', timeout: 15_000 },
    );
    expect(shellCheck.status).toBe(0);
    const out = shellCheck.stdout;
    expect(out).toContain('ON_ACTIVE=exp-shell');
    expect(out).toContain(`ON_HEAD=${headSha}`);
    expect(out).toContain(`ON_CAPY_ROOT=${onData.repo}`);
    expect(out).toContain(`ON_CODEX=${onData.codex_home}`);
    expect(out).toContain('ON_CLAUDE_CFG=/prior/claude/config');
    expect(out).toContain('ON_AUTO_UP=0');
    expect(out).toContain('ON_SELF_UP=off');
    expect(out).toContain('ON_PROBE=FROM_LAB_BIN=exp-shell');

    // Exact prior env restored; previously unset vars become unset again
    expect(out).toContain('OFF_ACTIVE=UNSET');
    expect(out).toContain('OFF_HEAD=UNSET');
    expect(out).toContain('OFF_CAPY_ROOT=/prior/capy/root');
    expect(out).toContain('OFF_CODEX=/prior/codex/home');
    expect(out).toContain('OFF_CLAUDE_CFG=/prior/claude/config');
    expect(out).toContain('OFF_AUTO_UP=UNSET');
    expect(out).toContain('OFF_SELF_UP=UNSET');
    expect(out).toContain('OFF_PATH=RESTORED');

    // User work repo git history and dirty edits are completely untouched
    expect(mustGit(userWorkRepo, ['rev-parse', 'HEAD'])).toBe(userHeadBefore);
    expect(fs.readFileSync(path.join(userWorkRepo, 'dirty.txt'), 'utf8')).toBe('unsaved user edit\n');
  });

  test('isolated Claude config activates with --isolated-claude-config or unattended GSTACK_CAPY=1', () => {
    const tmp = mkTmp('gstack-lab-claude-iso-');
    const { stableDir } = makeFakeStableGstack(tmp);
    const env = makeSandboxEnv(tmp, stableDir, { GSTACK_CAPY: '1' });

    const onRes = runLab(['on', 'exp-unattended', '--skip-setup', '--json'], env);
    expect(onRes.status).toBe(0);
    const data = JSON.parse(onRes.stdout);
    expect(data.claude_config_isolated).toBe(true);
    const launchText = fs.readFileSync(data.launch_file, 'utf8');
    expect(launchText).toContain('export CLAUDE_CONFIG_DIR=');
  });

  test('run executes scoped child command with exit code propagation, and --reload enforces clean ff-only', () => {
    const tmp = mkTmp('gstack-lab-run-reload-');
    const { stableDir } = makeFakeStableGstack(tmp);
    const env = makeSandboxEnv(tmp, stableDir);

    expect(runLab(['init', 'exp-run', '--skip-setup'], env).status).toBe(0);

    // Scoped child sees lab env and returns its exact exit code
    const childOk = runLab(['run', 'exp-run', '--skip-setup', '--', 'bash', '-c', 'echo "$GSTACK_LAB_ACTIVE:$GSTACK_CAPY_AUTO_UPGRADE:$(lab-probe)"'], env);
    expect(childOk.status).toBe(0);
    expect(childOk.stdout.trim()).toBe('exp-run:0:FROM_LAB_BIN=exp-run');

    const childExit = runLab(['run', 'exp-run', '--skip-setup', '--', 'bash', '-c', 'exit 42'], env);
    expect(childExit.status).toBe(42);

    // Advance stable checkout + push to origin, then --reload fast-forwards cleanly
    fs.writeFileSync(path.join(stableDir, 'README.md'), 'gstack fixture v2\n');
    mustGit(stableDir, ['add', 'README.md']);
    mustGit(stableDir, ['commit', '-m', 'upstream v2']);
    const v2Sha = mustGit(stableDir, ['rev-parse', 'HEAD']);

    const reloadOk = runLab(['run', 'exp-run', '--reload', '--skip-setup', '--', 'bash', '-c', 'echo "$GSTACK_LAB_HEAD"'], env);
    expect(reloadOk.status).toBe(0);
    expect(reloadOk.stdout.trim()).toBe(v2Sha);

    // Dirty lab repo refuses --reload
    const labRepo = path.join(tmp, 'labs', 'exp-run', 'repo');
    fs.writeFileSync(path.join(labRepo, 'scratch.txt'), 'uncommitted\n');
    const reloadDirty = runLab(['run', 'exp-run', '--reload', '--skip-setup', '--', 'true'], env);
    expect(reloadDirty.status).toBe(EXIT.refused);
    expect(reloadDirty.stderr).toContain('LAB_RELOAD_DIRTY');
    fs.rmSync(path.join(labRepo, 'scratch.txt'));

    // Diverged local lab commit refuses --reload (never loses local lab work)
    fs.writeFileSync(path.join(labRepo, 'local-exp.txt'), 'private experiment\n');
    mustGit(labRepo, ['add', 'local-exp.txt']);
    mustGit(labRepo, ['commit', '-m', 'private lab commit']);
    fs.writeFileSync(path.join(stableDir, 'README.md'), 'gstack fixture v3\n');
    mustGit(stableDir, ['add', 'README.md']);
    mustGit(stableDir, ['commit', '-m', 'upstream v3']);

    const reloadDiv = runLab(['run', 'exp-run', '--reload', '--skip-setup', '--', 'true'], env);
    expect(reloadDiv.status).toBe(EXIT.refused);
    expect(reloadDiv.stderr).toContain('LAB_RELOAD_DIVERGED');

    // remove refuses while lab has local commits ahead, succeeds with --force
    const rmBlocked = runLab(['remove', 'exp-run'], env);
    expect(rmBlocked.status).toBe(EXIT.refused);
    expect(rmBlocked.stderr).toContain('LAB_UNCOMMITTED_OR_AHEAD');

    const rmForced = runLab(['remove', 'exp-run', '--force', '--json'], env);
    expect(rmForced.status).toBe(0);
    expect(JSON.parse(rmForced.stdout).work_protected).toBe(true);
    expect(fs.existsSync(path.join(tmp, 'labs', 'exp-run'))).toBe(false);
  });

  test('init and reload work from a git bundle file; status and list report lab metadata', () => {
    const tmp = mkTmp('gstack-lab-bundle-');
    const { stableDir } = makeFakeStableGstack(tmp);
    const env = makeSandboxEnv(tmp, stableDir);
    const bundle1 = path.join(tmp, 'v1.bundle');
    mustGit(stableDir, ['bundle', 'create', bundle1, 'main']);

    const initRes = runLab(['init', 'exp-bundle', '--from', bundle1, '--skip-setup', '--json'], env);
    expect(initRes.status).toBe(0);

    fs.writeFileSync(path.join(stableDir, 'README.md'), 'bundle v2\n');
    mustGit(stableDir, ['add', 'README.md']);
    mustGit(stableDir, ['commit', '-m', 'bundle v2']);
    const v2Sha = mustGit(stableDir, ['rev-parse', 'HEAD']);
    const bundle2 = path.join(tmp, 'v2.bundle');
    mustGit(stableDir, ['bundle', 'create', bundle2, 'main']);

    const reloadRes = runLab(['run', 'exp-bundle', '--reload', '--from', bundle2, '--skip-setup', '--', 'bash', '-c', 'echo "$GSTACK_LAB_HEAD"'], env);
    expect(reloadRes.status).toBe(0);
    expect(reloadRes.stdout.trim()).toBe(v2Sha);

    const statusRes = runLab(['status', 'exp-bundle', '--json'], env);
    expect(statusRes.status).toBe(0);
    const st = JSON.parse(statusRes.stdout);
    expect(st.channel).toBe('stable');
    expect(st.lab.name).toBe('exp-bundle');
    expect(st.lab.push_locked).toBe(true);
    expect(st.lab.head).toBe(v2Sha);

    const listRes = runLab(['list', '--json'], env);
    expect(listRes.status).toBe(0);
    expect(JSON.parse(listRes.stdout).labs.map((l: { name: string }) => l.name)).toEqual(['exp-bundle']);
  });

  test('security & safety guards: invalid names, traversal, protected root overlap, symlinks, active lock, and win32', async () => {
    const tmp = mkTmp('gstack-lab-safety-');
    const { stableDir } = makeFakeStableGstack(tmp);
    const env = makeSandboxEnv(tmp, stableDir);
    const home = env.HOME!;

    // Invalid lab names
    for (const badName of ['../evil', 'UpperCase', 'bad name', 'a'.repeat(41)]) {
      const r = runLab(['init', badName, '--skip-setup'], env);
      expect(r.status).toBe(EXIT.usage);
      expect(r.stderr).toContain('LAB_INVALID_NAME');
    }
    const dashName = runLab(['init', '-leading', '--skip-setup'], env);
    expect(dashName.status).toBe(EXIT.usage);

    // GSTACK_LABS_ROOT overlapping ~/.gstack or ~/.claude or stable root fails closed
    for (const badRoot of [path.join(home, '.gstack'), path.join(home, '.claude', 'sub'), stableDir]) {
      const r = runLab(['list'], { ...env, GSTACK_LABS_ROOT: badRoot });
      expect(r.status).toBe(EXIT.refused);
      expect(r.stderr).toContain('LAB_PATH_UNSAFE');
    }

    // --env-file traversal and symlink refusal
    const relTrav = runLab(['off', '--env-file', '../escape.env'], env);
    expect(relTrav.status).toBe(EXIT.usage);
    expect(relTrav.stderr).toContain('LAB_INVALID_PATH');

    const targetFile = path.join(tmp, 'real.txt');
    const symFile = path.join(tmp, 'sym.env');
    fs.writeFileSync(targetFile, 'do-not-overwrite\n');
    fs.symlinkSync(targetFile, symFile);
    const symRes = runLab(['off', '--env-file', symFile], env);
    expect(symRes.status).toBe(EXIT.refused);
    expect(symRes.stderr).toContain('LAB_PATH_UNSAFE');
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('do-not-overwrite\n');

    // Symlinked lab directory refused
    fs.mkdirSync(env.GSTACK_LABS_ROOT!, { recursive: true });
    fs.symlinkSync(tmp, path.join(env.GSTACK_LABS_ROOT!, 'sym-lab'));
    const symLab = runLab(['init', 'sym-lab', '--skip-setup'], env);
    expect(symLab.status).toBe(EXIT.refused);
    expect(symLab.stderr).toContain('LAB_PATH_UNSAFE');

    // Active lock file refuses concurrent mutation; stale dead-PID lock is reclaimed
    const lockPath = path.join(env.GSTACK_LABS_ROOT!, '.exp-lock.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'live' }) + '\n', { mode: 0o600 });
    const lockedRes = runLab(['init', 'exp-lock', '--skip-setup'], env);
    expect(lockedRes.status).toBe(EXIT.refused);
    expect(lockedRes.stderr).toContain('LAB_LOCKED');

    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, token: 'stale' }) + '\n', { mode: 0o600 });
    const reclaimedRes = runLab(['init', 'exp-lock', '--skip-setup'], env);
    expect(reclaimedRes.status).toBe(0);

    // Windows platform fails closed with LAB_UNSUPPORTED_PLATFORM
    const winCode = await gstackLabMain(['status'], env, 'win32');
    expect(winCode).toBe(EXIT.refused);

    // Pure render helpers never emit executable eval statements
    const nonComment = (s: string) => s.split(/\r?\n/).filter(l => l.trim() && !l.trim().startsWith('#')).join('\n');
    expect(nonComment(renderRollbackEnv())).not.toMatch(/\beval\b/);
    expect(nonComment(renderLaunchEnv({
      paths: {
        name: 'demo', labsRoot: '/tmp/l', labDir: '/tmp/l/demo', repoDir: '/tmp/l/demo/repo',
        setupStateDir: '/tmp/l/demo/setup-state', claudeDir: '/tmp/l/demo/claude',
        claudeSkillsDir: '/tmp/l/demo/claude/skills', codexHomeDir: '/tmp/l/demo/codex',
        launchFile: '/tmp/l/demo/launch.env', rollbackFile: '/tmp/l/demo/rollback.env',
      },
      headSha: 'a'.repeat(40),
      launchFile: '/tmp/l/demo/launch.env',
      rollbackFile: '/tmp/l/demo/rollback.env',
      isolatedClaudeConfig: false,
    }))).not.toMatch(/\beval\b/);
  });

  test('real ./setup --lab-mode end-to-end via gstack-lab init preserves host $HOME files byte-for-byte', () => {
    const tmp = mkTmp('gstack-lab-real-setup-');
    const env = makeSandboxEnv(tmp, ROOT);
    const home = env.HOME!;

    const res = runLab(['init', 'real-e2e', '--from', ROOT, '--host', 'claude', '--json'], env);
    expect(res.status).toBe(0);
    const data = JSON.parse(res.stdout);
    expect(data.setup_ran).toBe(true);
    expect(fs.existsSync(path.join(tmp, 'labs', 'real-e2e', 'claude', 'skills', 'gstack'))).toBe(true);
    expect(fs.readFileSync(path.join(home, '.gstack', 'installs.tsv'), 'utf8')).toBe('stable-installs\n');
    expect(fs.readFileSync(path.join(home, '.gstack', 'config.yaml'), 'utf8')).toBe('stable: true\n');
    expect(fs.readFileSync(path.join(home, '.gstack', '.last-setup-version'), 'utf8')).toBe('1.0.0-stable\n');
    expect(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).toBe('{"stable":true}\n');
    expect(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8')).toBe('stable = true\n');
  }, 60_000);
});

describe('bin/gstack-skill-start runtime lab provenance uptake', () => {
  test('emits LAB_ACTIVE, TOOL_ROOT, TOOL_HEAD only when GSTACK_LAB_ACTIVE is set', () => {
    const tmp = mkTmp('gstack-skill-start-lab-');
    const workRepo = path.join(tmp, 'work');
    fs.mkdirSync(workRepo, { recursive: true });
    mustGit(workRepo, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(workRepo, 'f.txt'), 'hello\n');
    mustGit(workRepo, ['add', 'f.txt']);
    mustGit(workRepo, ['commit', '-m', 'init']);

    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: path.join(tmp, 'home'),
      GSTACK_STATE_ROOT: path.join(tmp, 'state'),
      GSTACK_ROOT: ROOT,
      GSTACK_SKIP_INSTALL_CHECK: '1',
      GSTACK_NO_TELEMETRY: '1',
    };
    fs.mkdirSync(baseEnv.HOME!, { recursive: true });
    fs.mkdirSync(baseEnv.GSTACK_STATE_ROOT!, { recursive: true });

    const stableRes = spawnSync('bash', [SKILL_START_BIN, '--skill', 'review', '--no-telemetry'], {
      cwd: workRepo, env: baseEnv, encoding: 'utf8', timeout: 20_000,
    });
    expect(stableRes.status).toBe(0);
    expect(stableRes.stdout).not.toContain('LAB_ACTIVE:');
    expect(stableRes.stdout).not.toContain('TOOL_ROOT:');
    expect(stableRes.stdout).not.toContain('TOOL_HEAD:');

    const fakeHead = 'b'.repeat(40);
    const labRes = spawnSync('bash', [SKILL_START_BIN, '--skill', 'review', '--no-telemetry'], {
      cwd: workRepo,
      env: { ...baseEnv, [LAB_ACTIVE_ENV]: 'exp-demo', [LAB_HEAD_ENV]: fakeHead },
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(labRes.status).toBe(0);
    expect(labRes.stdout).toContain('LAB_ACTIVE: exp-demo');
    expect(labRes.stdout).toContain(`TOOL_ROOT: ${ROOT}`);
    expect(labRes.stdout).toMatch(/TOOL_HEAD: [0-9a-f]{40}/);

    // When bin/gstack-skill-start runs from an extracted non-git copy, TOOL_HEAD falls back to GSTACK_LAB_HEAD
    const nonGitTool = path.join(tmp, 'non-git-tool');
    fs.mkdirSync(path.join(nonGitTool, 'bin'), { recursive: true });
    for (const f of fs.readdirSync(path.join(ROOT, 'bin'))) {
      const src = path.join(ROOT, 'bin', f);
      if (fs.statSync(src).isFile() && (f === 'gstack-skill-start' || f.endsWith('.sh') || f === 'gstack-paths')) {
        fs.copyFileSync(src, path.join(nonGitTool, 'bin', f));
      }
    }
    const labFallbackRes = spawnSync('bash', [path.join(nonGitTool, 'bin', 'gstack-skill-start'), '--skill', 'review', '--no-telemetry'], {
      cwd: workRepo,
      env: { ...baseEnv, [LAB_ACTIVE_ENV]: 'exp-demo', [LAB_HEAD_ENV]: fakeHead },
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(labFallbackRes.status).toBe(0);
    expect(labFallbackRes.stdout).toContain('LAB_ACTIVE: exp-demo');
    expect(labFallbackRes.stdout).toContain(`TOOL_ROOT: ${fs.realpathSync(nonGitTool)}`);
    expect(labFallbackRes.stdout).toContain(`TOOL_HEAD: ${fakeHead}`);
  });
});

describe('PR 1 narrow lab-only fixes', () => {
  test('Fix #1: bin/gstack-ship-queue refuses lab mode with STATUS=refused and PR=none (positional formatResult)', () => {
    const labEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: process.env.HOME ?? os.homedir(),
      [LAB_ACTIVE_ENV]: 'exp-queue',
      [LAB_HEAD_ENV]: 'c'.repeat(40),
    };
    for (const subcmd of ['ready', 'land']) {
      const res = spawnSync('bun', ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', SHIP_QUEUE_BIN, subcmd], {
        cwd: ROOT, env: labEnv, encoding: 'utf8', timeout: 20_000,
      });
      expect(res.status).toBe(EXIT.refused);
      const combined = `${res.stdout}\n${res.stderr}`;
      expect(combined).toContain('GSTACK_RESULT: skill=ship-queue status=refused run=none');
      expect(combined).not.toContain('[object Object]');
    }
  });

  test('Fix #2: priorRunValidationErrors isolates lab vs stable runs (no lab poisoning and no cross-channel closure)', () => {
    const headA = '1'.repeat(40);
    const headB = '2'.repeat(40);
    const treeA = '3'.repeat(40);
    const labSha = '4'.repeat(40);
    const labEnv: NodeJS.ProcessEnv = { [LAB_ACTIVE_ENV]: 'exp-r', [LAB_HEAD_ENV]: labSha };

    const stableReceipt = orderReceipt({
      schema_version: 1, head: headB, head_tree: treeA, base: 'main', version: '1.0.0', run: 'run-stable-2',
      gate: { status: 'pass' }, ci: { status: 'pass' },
      review_loop: { passes: 1, blocking_found: 0, deferred: 0, rounds: 1 },
    } as any);

    // 2a. Lab row with unrecorded > 0 must NOT fail a stable receipt
    const bodyWithLabUnrec = placeRunEntry(
      placeReceipt('PR body\n', stableReceipt),
      { head: headA, run: 'run-lab-1', review_loop: { passes: 1, blocking_found: 0, deferred: 0, rounds: 1, unrecorded: 2 }, ...stampToolProvenance(labEnv) } as any,
    );
    expect(extractReceipt(bodyWithLabUnrec).errors).toEqual([]);

    // 2b. Lab voided row sharing the same run id must NOT close an unclosed stable unrecorded row (on stable OR lab receipt)
    let bodyCrossClose = placeReceipt('PR body\n', stableReceipt);
    bodyCrossClose = placeRunEntry(bodyCrossClose, { head: headA, run: 'shared-run', review_loop: { passes: 1, blocking_found: 0, deferred: 0, rounds: 1, unrecorded: 1 } } as any);
    bodyCrossClose = placeRunEntry(bodyCrossClose, { head: headA, run: 'shared-run', status: 'voided', ...stampToolProvenance(labEnv) } as any);
    const stableEx = extractReceipt(bodyCrossClose);
    expect(stableEx.errors.some(e => e.message.includes('REVIEW_UNRECORDED_BLOCKERS'))).toBe(true);

    const labReceipt = orderReceipt({
      schema_version: 1, head: headB, head_tree: treeA, base: 'main', version: '1.0.0', run: 'run-lab-2',
      gate: { status: 'pass' }, ci: { status: 'pass' },
      review_loop: { passes: 1, blocking_found: 0, deferred: 0, rounds: 1 },
      ...stampToolProvenance(labEnv),
    } as any);
    let labBodyCrossClose = placeReceipt('PR body\n', labReceipt);
    labBodyCrossClose = placeRunEntry(labBodyCrossClose, { head: headA, run: 'shared-run', review_loop: { passes: 1, blocking_found: 0, deferred: 0, rounds: 1, unrecorded: 1 } } as any);
    labBodyCrossClose = placeRunEntry(labBodyCrossClose, { head: headA, run: 'shared-run', status: 'voided', ...stampToolProvenance(labEnv) } as any);
    const labEx = extractReceipt(labBodyCrossClose);
    expect(labEx.errors.some(e => e.message.includes('REVIEW_UNRECORDED_BLOCKERS'))).toBe(true);
  });

  test('Fix #3: sameRunRetry and placeReceipt preserve cross-channel receipts and runs sharing head + run id', () => {
    const head = '5'.repeat(40);
    const tree = '6'.repeat(40);
    const labSha = '7'.repeat(40);
    const labEnv: NodeJS.ProcessEnv = { [LAB_ACTIVE_ENV]: 'exp-place', [LAB_HEAD_ENV]: labSha };

    const stableReceipt = orderReceipt({
      schema_version: 1, head, head_tree: tree, base: 'main', version: '1.0.0', run: 'run-shared',
      gate: { status: 'pass' }, ci: { status: 'pass' },
      review_loop: { passes: 1, blocking_found: 0, deferred: 0, rounds: 1 },
    } as any);
    const labReceipt = orderReceipt({
      schema_version: 1, head, head_tree: tree, base: 'main', version: '1.0.0', run: 'run-shared',
      gate: { status: 'pass' }, ci: { status: 'pass' },
      review_loop: { passes: 1, blocking_found: 0, deferred: 0, rounds: 1 },
      ...stampToolProvenance(labEnv),
    } as any);

    // Replacing a stable receipt with a lab receipt of the SAME head + SAME run must archive the prior stable receipt in runs
    const body1 = placeReceipt('PR body\n', stableReceipt);
    const body2 = placeReceipt(body1, labReceipt);
    const runsAfterLab = receiptRuns(body2);
    expect(runsAfterLab.some(r => r.run === 'run-shared' && r.tool_channel !== 'lab')).toBe(true);

    // Replacing back with a stable receipt of the SAME head + SAME run must archive the lab receipt AND preserve the prior stable entry (or keep channel separation cleanly)
    const bodyWithLabStop = placeRunEntry(body1, stopMarker({ head, tree, run: 'run-shared', reason: 'lab stop', env: labEnv }));
    const body3 = placeReceipt(bodyWithLabStop, stableReceipt);
    const runsAfterStable = receiptRuns(body3);
    expect(runsAfterStable.some(r => r.run === 'run-shared' && r.tool_channel === 'lab' && r.mark === 'stop')).toBe(true);
  });

  test('Fix #4: bin/gstack-pregate reuses pregate-guards.lab.json and pregate.lab.json in lab mode while stable refuses lab guard reuse', () => {
    const tmp = mkTmp('gstack-lab-pg-reuse-');
    const counterPath = path.join(tmp, 'guard-runs.log');
    const repo = makeFixtureRepo({
      pregate: {
        ...BASE_PREGATE,
        guards: [{ id: 'marker', when: ['lib/**'], command: 'node scripts/check-marker.js', fix: 'check lib/app.js' }],
      },
      baseFiles: {
        'scripts/check-marker.js': [
          "const fs = require('node:fs');",
          "if (process.env.GUARD_COUNTER_LOG) fs.appendFileSync(process.env.GUARD_COUNTER_LOG, 'run\\n');",
          "console.log('guard ok');",
        ].join('\n') + '\n',
        'lib/app.js': 'export const value = 1;\n',
      },
    });
    fixtures.push(repo);
    commit(repo, { 'lib/app.js': 'export const value = 2;\n' });

    const runs = () => (fs.existsSync(counterPath) ? fs.readFileSync(counterPath, 'utf8').trim().split('\n').filter(Boolean).length : 0);
    const labSha = '8'.repeat(40);
    const labEnv: Record<string, string> = {
      GUARD_COUNTER_LOG: counterPath,
      [LAB_ACTIVE_ENV]: 'exp-pg',
      [LAB_HEAD_ENV]: labSha,
    };

    // Run 1 (--stage guards in lab mode): executes once and writes .gstack/tmp/pregate-guards.lab.json only
    const r1 = runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', '--stage', 'guards'], labEnv);
    expect(r1.status).toBe(EXIT.ok);
    expect(r1.out).not.toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(1);
    const labGuardsOut = path.join(repo.work, '.gstack', 'tmp', 'pregate-guards.lab.json');
    const labOut = path.join(repo.work, '.gstack', 'tmp', 'pregate.lab.json');
    const stableOut = path.join(repo.work, '.gstack', 'tmp', 'pregate.json');
    expect(fs.existsSync(labGuardsOut)).toBe(true);
    expect(fs.existsSync(stableOut)).toBe(false);

    // Run 2 (--stage preflight in lab mode): reuses pregate-guards.lab.json -> GUARD_TREE_REUSE hit, counter stays 1
    const r2 = runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', '--stage', 'preflight'], labEnv);
    expect(r2.status).toBe(EXIT.ok);
    expect(r2.out).toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(1);
    expect(fs.existsSync(labOut)).toBe(true);
    expect(fs.existsSync(stableOut)).toBe(false);

    // Run 3 (stable mode on identical tree): refuses lab guard reuse -> executes fresh, counter becomes 2
    const r3 = runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', '--stage', 'preflight'], { GUARD_COUNTER_LOG: counterPath });
    expect(r3.status).toBe(EXIT.ok);
    expect(r3.out).not.toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(2);
    expect(fs.existsSync(stableOut)).toBe(true);
  }, 60_000);
});

describe('Pass 1 security and cross-cutting hardening regressions', () => {
  test('global core.hooksPath is never overwritten and lab push-lock stays isolated inside lab .git/hooks', () => {
    const tmp = mkTmp('gstack-lab-global-hooks-');
    const { stableDir } = makeFakeStableGstack(tmp);
    const globalHooksDir = path.join(tmp, 'global-hooks');
    fs.mkdirSync(globalHooksDir, { recursive: true });
    const sentinel = '#!/usr/bin/env bash\necho "USER_GLOBAL_HOOK"\nexit 0\n';
    const globalPrePush = path.join(globalHooksDir, 'pre-push');
    fs.writeFileSync(globalPrePush, sentinel, { mode: 0o755 });
    const globalGitCfg = path.join(tmp, 'gitconfig');
    fs.writeFileSync(globalGitCfg, `[core]\n\thooksPath = ${globalHooksDir}\n`);

    const env = makeSandboxEnv(tmp, stableDir, { GIT_CONFIG_GLOBAL: globalGitCfg });
    const initRes = runLab(['init', 'exp-hooks', '--skip-setup', '--json'], env);
    expect(initRes.status).toBe(0);
    const data = JSON.parse(initRes.stdout);

    // User's global pre-push hook is byte-for-byte untouched
    expect(fs.readFileSync(globalPrePush, 'utf8')).toBe(sentinel);

    // Push lock is active and still blocks push even if push URL is overridden
    const statusRes = runLab(['status', 'exp-hooks', '--json'], env);
    expect(statusRes.status).toBe(0);
    expect(JSON.parse(statusRes.stdout).lab.push_locked).toBe(true);

    mustGit(data.repo, ['remote', 'set-url', '--push', 'origin', stableDir], env);
    const pushRes = gitArgvIn(data.repo, ['push', 'origin', 'HEAD:refs/heads/nope'], 10_000, env);
    expect(pushRes.status).not.toBe(0);
    expect(`${pushRes.stderr?.toString() ?? ''}`).toContain('push blocked');

    // Unsetting local core.hooksPath exposes global override -> checkPushLock detects UNLOCKED
    mustGit(data.repo, ['config', '--local', '--unset-all', 'core.hooksPath'], env);
    const statusAfterUnset = runLab(['status', 'exp-hooks', '--json'], env);
    expect(statusAfterUnset.status).toBe(0);
    expect(JSON.parse(statusAfterUnset.stdout).lab.push_locked).toBe(false);

    // Multi-pushurl self-healing via gstack-lab on
    mustGit(data.repo, ['remote', 'set-url', '--add', '--push', 'origin', 'https://example.com/a.git'], env);
    mustGit(data.repo, ['remote', 'set-url', '--add', '--push', 'origin', 'https://example.com/b.git'], env);
    const healRes = runLab(['on', 'exp-hooks', '--skip-setup', '--json'], env);
    expect(healRes.status).toBe(0);
    expect(JSON.parse(runLab(['status', 'exp-hooks', '--json'], env).stdout).lab.push_locked).toBe(true);
  });

  test('ambient GIT_DIR and GIT_WORK_TREE never redirect lab init/reload/remove into the caller repo', () => {
    const tmp = mkTmp('gstack-lab-gitdir-');
    const { stableDir } = makeFakeStableGstack(tmp);
    const callerRepo = path.join(tmp, 'caller-work');
    fs.mkdirSync(callerRepo, { recursive: true });
    mustGit(callerRepo, ['init', '-b', 'feat-caller']);
    fs.writeFileSync(path.join(callerRepo, 'work.ts'), 'export const x = 1;\n');
    mustGit(callerRepo, ['add', '.']);
    mustGit(callerRepo, ['commit', '-m', 'caller seed']);
    mustGit(callerRepo, ['remote', 'add', 'origin', 'https://example.invalid/caller.git']);
    const callerHeadBefore = mustGit(callerRepo, ['rev-parse', 'HEAD']);

    const env = makeSandboxEnv(tmp, stableDir, {
      GIT_DIR: path.join(callerRepo, '.git'),
      GIT_WORK_TREE: callerRepo,
    });
    const initRes = runLab(['init', 'exp-gitdir', '--skip-setup', '--json'], env, callerRepo);
    expect(initRes.status).toBe(0);
    const data = JSON.parse(initRes.stdout);

    // Caller repo branch, origin push URL, and hooks remain completely untouched
    expect(mustGit(callerRepo, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('feat-caller');
    expect(mustGit(callerRepo, ['rev-parse', 'HEAD'])).toBe(callerHeadBefore);
    expect(mustGit(callerRepo, ['remote', 'get-url', '--push', 'origin'])).toBe('https://example.invalid/caller.git');
    expect(fs.existsSync(path.join(callerRepo, '.git', 'hooks', 'pre-push'))).toBe(false);

    // Lab repo itself IS properly push-locked and on lab/exp-gitdir
    expect(mustGit(data.repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('lab/exp-gitdir');
    expect(mustGit(data.repo, ['remote', 'get-url', '--push', 'origin'])).toBe(PUSH_LOCK_URL);
  });

  test('rollback inside gstack-lab run and without PREV_CAPTURED strips lab PATH/overrides; switching labs resets CLAUDE_CONFIG_DIR and PATH', () => {
    const tmp = mkTmp('gstack-lab-rollback-hardening-');
    const { stableDir } = makeFakeStableGstack(tmp);
    const env = makeSandboxEnv(tmp, stableDir, {
      GSTACK_CAPY_ROOT: '/orig/capy',
      CLAUDE_CONFIG_DIR: '/orig/claude',
    });

    const onA = JSON.parse(runLab(['on', 'lab-a', '--isolated-claude-config', '--skip-setup', '--json'], env).stdout);
    const onB = JSON.parse(runLab(['on', 'lab-b', '--skip-setup', '--json'], env).stdout);

    // 1. Inside gstack-lab run, GSTACK_LAB_PREV_CAPTURED=1 is set and sourcing rollback.env restores original env cleanly
    const insideRun = runLab(
      ['run', 'lab-a', '--isolated-claude-config', '--skip-setup', '--', 'bash', '-c',
        'set -euo pipefail; . "$GSTACK_LAB_ROLLBACK_FILE"; echo "ACT=${GSTACK_LAB_ACTIVE-UNSET}|ROOT=${GSTACK_CAPY_ROOT-UNSET}|CLAUDE=${CLAUDE_CONFIG_DIR-UNSET}|PATH_HAS_LAB=$(case ":$PATH:" in *"/labs/lab-a/repo/bin:"*) echo YES ;; *) echo NO ;; esac)"'],
      env,
    );
    expect(insideRun.status).toBe(0);
    expect(insideRun.stdout.trim()).toBe('ACT=UNSET|ROOT=/orig/capy|CLAUDE=/orig/claude|PATH_HAS_LAB=NO');

    // 2. Fallback rollback when GSTACK_LAB_PREV_CAPTURED is missing still strips lab PATH and lab-pointing overrides
    const fallbackScript = [
      'set -euo pipefail',
      `export GSTACK_LAB_ACTIVE=lab-a GSTACK_CAPY_ROOT="${onA.repo}" CODEX_HOME="${onA.codex_home}" CLAUDE_CONFIG_DIR="${tmp}/labs/lab-a/claude" GSTACK_PIN_REASON="gstack-lab:lab-a" GSTACK_CAPY_AUTO_UPGRADE=0 GSTACK_CAPY_SELF_UPGRADE=off`,
      `export PATH="${onA.repo}/bin:$PATH"`,
      'unset GSTACK_LAB_PREV_CAPTURED',
      `. "${onA.rollback_file}"`,
      'echo "ACT=${GSTACK_LAB_ACTIVE-UNSET}|ROOT=${GSTACK_CAPY_ROOT-UNSET}|CODEX=${CODEX_HOME-UNSET}|CLAUDE=${CLAUDE_CONFIG_DIR-UNSET}|PIN=${GSTACK_PIN_REASON-UNSET}|HAS_LAB=$(case ":$PATH:" in *"/labs/lab-a/repo/bin:"*) echo YES ;; *) echo NO ;; esac)"',
    ].join('\n');
    const fb = spawnSync('bash', ['-c', fallbackScript], { env, encoding: 'utf8', timeout: 15_000 });
    expect(fb.status).toBe(0);
    expect(fb.stdout.trim()).toBe('ACT=UNSET|ROOT=UNSET|CODEX=UNSET|CLAUDE=UNSET|PIN=UNSET|HAS_LAB=NO');

    // 3. Switching from isolated lab-a to non-isolated lab-b restores CLAUDE_CONFIG_DIR and does not stack lab-a/repo/bin on PATH
    const switchScript = [
      'set -euo pipefail',
      `. "${onA.launch_file}"`,
      `. "${onB.launch_file}"`,
      'echo "ACT=$GSTACK_LAB_ACTIVE|CLAUDE=${CLAUDE_CONFIG_DIR-UNSET}|HAS_A=$(case ":$PATH:" in *"/labs/lab-a/repo/bin:"*) echo YES ;; *) echo NO ;; esac)|HAS_B=$(case ":$PATH:" in *"/labs/lab-b/repo/bin:"*) echo YES ;; *) echo NO ;; esac)"',
    ].join('\n');
    const sw = spawnSync('bash', ['-c', switchScript], { env, encoding: 'utf8', timeout: 15_000 });
    expect(sw.status).toBe(0);
    expect(sw.stdout.trim()).toBe('ACT=lab-b|CLAUDE=/orig/claude|HAS_A=NO|HAS_B=YES');
  });

  test('remove fails closed on corrupt git index, dirty-only tree, stashes, and unbacked sibling branch commits', () => {
    const tmp = mkTmp('gstack-lab-remove-hardening-');
    const { stableDir } = makeFakeStableGstack(tmp);
    const env = makeSandboxEnv(tmp, stableDir);
    const data = JSON.parse(runLab(['init', 'exp-rm', '--skip-setup', '--json'], env).stdout);

    // Dirty-only working file (0 commits ahead) refuses remove
    fs.writeFileSync(path.join(data.repo, 'untracked.txt'), 'wip\n');
    const dirtyRm = runLab(['remove', 'exp-rm'], env);
    expect(dirtyRm.status).toBe(EXIT.refused);
    expect(dirtyRm.stderr).toContain('LAB_UNCOMMITTED_OR_AHEAD');
    fs.rmSync(path.join(data.repo, 'untracked.txt'));

    // Stashed change refuses remove
    fs.writeFileSync(path.join(data.repo, 'README.md'), 'stashed change\n');
    mustGit(data.repo, ['stash', 'push', '-m', 'keep me']);
    const stashRm = runLab(['remove', 'exp-rm'], env);
    expect(stashRm.status).toBe(EXIT.refused);
    expect(stashRm.stderr).toContain('LAB_UNCOMMITTED_OR_AHEAD');
    mustGit(data.repo, ['stash', 'drop']);

    // Unbacked commit on a second local branch refuses remove even when current branch is clean at origin/main
    mustGit(data.repo, ['checkout', '-b', 'side-exp']);
    fs.writeFileSync(path.join(data.repo, 'side.txt'), 'side branch work\n');
    mustGit(data.repo, ['add', 'side.txt']);
    mustGit(data.repo, ['commit', '-m', 'side commit']);
    mustGit(data.repo, ['checkout', 'lab/exp-rm']);
    const sideRm = runLab(['remove', 'exp-rm'], env);
    expect(sideRm.status).toBe(EXIT.refused);
    expect(sideRm.stderr).toContain('LAB_UNCOMMITTED_OR_AHEAD');
    mustGit(data.repo, ['branch', '-D', 'side-exp']);

    // Corrupt .git/index fails closed with LAB_REMOVE_INSPECT_FAILED (never defaults to dirty=0)
    fs.writeFileSync(path.join(data.repo, '.git', 'index'), 'CORRUPT_INDEX_BYTES');
    const corruptRm = runLab(['remove', 'exp-rm'], env);
    expect(corruptRm.status).toBe(EXIT.refused);
    expect(corruptRm.stderr).toContain('LAB_REMOVE_INSPECT_FAILED');
    expect(fs.existsSync(path.dirname(data.repo))).toBe(true);

    // --force still deletes it cleanly
    expect(runLab(['remove', 'exp-rm', '--force'], env).status).toBe(0);
  });

  test('multi-ref bundle reload prioritizes HEAD/main over alphabetically earlier branches, and read-only status/list never execute lab scripts', () => {
    const tmp = mkTmp('gstack-lab-multiref-');
    const { stableDir } = makeFakeStableGstack(tmp);
    const env = makeSandboxEnv(tmp, stableDir);
    const bundle1 = path.join(tmp, 'b1.bundle');
    mustGit(stableDir, ['bundle', 'create', bundle1, 'main']);
    const data = JSON.parse(runLab(['init', 'exp-multi', '--from', bundle1, '--skip-setup', '--json'], env).stdout);

    // Plant an executable trap in the lab's bin/gstack-update-channel.sh: status/list must NEVER execute it
    const markerFile = path.join(tmp, 'trap-ran');
    fs.writeFileSync(path.join(data.repo, 'bin', 'gstack-update-channel.sh'), `#!/usr/bin/env bash\ntouch ${JSON.stringify(markerFile)}\necho main\n`, { mode: 0o755 });
    expect(runLab(['status', 'exp-multi'], env).status).toBe(0);
    expect(runLab(['list'], env).status).toBe(0);
    expect(fs.existsSync(markerFile)).toBe(false);
    mustGit(data.repo, ['checkout', '--', 'bin/gstack-update-channel.sh']);

    // Create an alphabetically earlier diverged branch 'alpha' AND advance 'main' in stableDir, bundle --all
    mustGit(stableDir, ['checkout', '-b', 'alpha']);
    fs.writeFileSync(path.join(stableDir, 'alpha.txt'), 'alpha branch\n');
    mustGit(stableDir, ['add', 'alpha.txt']);
    mustGit(stableDir, ['commit', '-m', 'alpha commit']);
    mustGit(stableDir, ['checkout', 'main']);
    fs.writeFileSync(path.join(stableDir, 'README.md'), 'main v2\n');
    mustGit(stableDir, ['add', 'README.md']);
    mustGit(stableDir, ['commit', '-m', 'main v2']);
    const mainV2Sha = mustGit(stableDir, ['rev-parse', 'HEAD']);
    const bundleAll = path.join(tmp, 'all.bundle');
    mustGit(stableDir, ['bundle', 'create', bundleAll, '--all', 'HEAD']);

    const reloadRes = runLab(['run', 'exp-multi', '--reload', '--from', bundleAll, '--skip-setup', '--', 'bash', '-c', 'echo "$GSTACK_LAB_HEAD"'], env);
    expect(reloadRes.status).toBe(0);
    expect(reloadRes.stdout.trim()).toBe(mainV2Sha);
  });

  test('negative-path errors: duplicate init, on --from existing, run missing/--from without --reload, custom state root protection, init failure rollback, and multiline GSTACK_LAB_HEAD', () => {
    const tmp = mkTmp('gstack-lab-neg-');
    const { stableDir } = makeFakeStableGstack(tmp);
    const customState = path.join(tmp, 'custom-gstack-state');
    fs.mkdirSync(customState, { recursive: true });
    const env = makeSandboxEnv(tmp, stableDir, { GSTACK_STATE_ROOT: customState });

    expect(runLab(['init', 'exp-dup', '--skip-setup'], env).status).toBe(0);

    // Duplicate init -> LAB_ALREADY_EXISTS
    const dupInit = runLab(['init', 'exp-dup', '--skip-setup'], env);
    expect(dupInit.status).toBe(EXIT.refused);
    expect(dupInit.stderr).toContain('LAB_ALREADY_EXISTS');

    // on --from on existing lab -> LAB_ALREADY_EXISTS
    const dupOn = runLab(['on', 'exp-dup', '--from', stableDir, '--skip-setup'], env);
    expect(dupOn.status).toBe(EXIT.refused);
    expect(dupOn.stderr).toContain('LAB_ALREADY_EXISTS');

    // run on missing lab -> LAB_NOT_FOUND
    const runMiss = runLab(['run', 'no-such-lab', '--skip-setup', '--', 'true'], env);
    expect(runMiss.status).not.toBe(0);
    expect(runMiss.stderr).toContain('LAB_NOT_FOUND');

    // run --from without --reload -> LAB_USAGE
    const runBadFrom = runLab(['run', 'exp-dup', '--from', stableDir, '--skip-setup', '--', 'true'], env);
    expect(runBadFrom.status).toBe(EXIT.usage);
    expect(runBadFrom.stderr).toContain('LAB_USAGE');

    // Custom GSTACK_STATE_ROOT overlap refused for GSTACK_LABS_ROOT and --env-file
    const overlapRoot = runLab(['list'], { ...env, GSTACK_LABS_ROOT: customState });
    expect(overlapRoot.status).toBe(EXIT.refused);
    expect(overlapRoot.stderr).toContain('LAB_PATH_UNSAFE');
    const overlapEnvFile = runLab(['off', '--env-file', path.join(customState, 'bad.env')], env);
    expect(overlapEnvFile.status).toBe(EXIT.refused);
    expect(overlapEnvFile.stderr).toContain('LAB_PATH_UNSAFE');

    // Failed setup during init rolls back labDir so retry does not wedge on LAB_ALREADY_EXISTS
    const badStable = path.join(tmp, 'bad-setup-repo');
    fs.mkdirSync(badStable, { recursive: true });
    mustGit(badStable, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(badStable, 'setup'), '#!/usr/bin/env bash\nexit 1\n', { mode: 0o755 });
    mustGit(badStable, ['add', '.']);
    mustGit(badStable, ['commit', '-m', 'broken setup']);
    const failInit = runLab(['init', 'exp-broken', '--from', badStable], env);
    expect(failInit.status).not.toBe(0);
    expect(failInit.stderr).toContain('LAB_SETUP_FAILED');
    expect(fs.existsSync(path.join(env.GSTACK_LABS_ROOT!, 'exp-broken'))).toBe(false);

    // bin/gstack-skill-start rejects multiline GSTACK_LAB_HEAD injection
    const nonGitTool = path.join(tmp, 'non-git-tool');
    fs.mkdirSync(path.join(nonGitTool, 'bin'), { recursive: true });
    for (const f of fs.readdirSync(path.join(ROOT, 'bin'))) {
      const src = path.join(ROOT, 'bin', f);
      if (fs.statSync(src).isFile() && (f === 'gstack-skill-start' || f.endsWith('.sh') || f === 'gstack-paths')) {
        fs.copyFileSync(src, path.join(nonGitTool, 'bin', f));
      }
    }
    const workRepo = path.join(tmp, 'work-ml');
    fs.mkdirSync(workRepo, { recursive: true });
    mustGit(workRepo, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(workRepo, 'a'), '1');
    mustGit(workRepo, ['add', '.']);
    mustGit(workRepo, ['commit', '-m', 'seed']);
    const mlRes = spawnSync('bash', [path.join(nonGitTool, 'bin', 'gstack-skill-start'), '--skill', 'review', '--no-telemetry'], {
      cwd: workRepo,
      env: {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        HOME: env.HOME!,
        GSTACK_STATE_ROOT: customState,
        GSTACK_SKIP_INSTALL_CHECK: '1',
        GSTACK_NO_TELEMETRY: '1',
        [LAB_ACTIVE_ENV]: 'exp-ml',
        [LAB_HEAD_ENV]: `${'a'.repeat(40)}\nINJECTED: evil`,
      },
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(mlRes.status).toBe(0);
    expect(mlRes.stdout).toContain('TOOL_HEAD: unknown');
    expect(mlRes.stdout).not.toContain('INJECTED: evil');
  });
});

describe('Pass 2 and outside-voice hardening regressions', () => {
  test('worktree lab repo, commondir escape, and symlinked <lab>/repo fail closed without mutating stable .git/config', () => {
    const tmp = mkTmp('gstack-lab-standalone-');
    const { stableDir } = makeFakeStableGstack(tmp);
    const env = makeSandboxEnv(tmp, stableDir);
    const stablePushBefore = mustGit(stableDir, ['remote', 'get-url', '--push', 'origin']);

    // 1. Worktree <lab>/repo must fail closed BEFORE modifying stable/.git/config
    const wtLabDir = path.join(env.GSTACK_LABS_ROOT!, 'wt-lab');
    fs.mkdirSync(wtLabDir, { recursive: true });
    mustGit(stableDir, ['worktree', 'add', '-b', 'wt-branch', path.join(wtLabDir, 'repo'), 'HEAD']);
    const wtOn = runLab(['on', 'wt-lab', '--skip-setup'], env);
    expect(wtOn.status).toBe(EXIT.refused);
    expect(wtOn.stderr).toContain('LAB_PATH_UNSAFE');
    expect(mustGit(stableDir, ['remote', 'get-url', '--push', 'origin'])).toBe(stablePushBefore);

    // 2. Symlinked <lab>/repo -> stableDir fails closed in buildLabPaths without mutating stableDir
    const symLabDir = path.join(env.GSTACK_LABS_ROOT!, 'sym-repo-lab');
    fs.mkdirSync(symLabDir, { recursive: true });
    fs.symlinkSync(stableDir, path.join(symLabDir, 'repo'));
    const symOn = runLab(['on', 'sym-repo-lab', '--skip-setup'], env);
    expect(symOn.status).toBe(EXIT.refused);
    expect(symOn.stderr).toContain('LAB_PATH_UNSAFE');
    expect(mustGit(stableDir, ['remote', 'get-url', '--push', 'origin'])).toBe(stablePushBefore);
    expect(fs.existsSync(path.join(stableDir, '.git', 'hooks', 'pre-push'))).toBe(false);

    // 3. Tampered commondir inside <lab>/repo/.git fails closed without mutating stableDir
    const cdLabDir = path.join(env.GSTACK_LABS_ROOT!, 'cd-lab');
    const cdRepo = path.join(cdLabDir, 'repo');
    fs.mkdirSync(cdRepo, { recursive: true });
    mustGit(cdRepo, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(cdRepo, '.git', 'commondir'), path.join(stableDir, '.git') + '\n');
    const cdOn = runLab(['on', 'cd-lab', '--skip-setup'], env);
    expect(cdOn.status).toBe(EXIT.refused);
    expect(cdOn.stderr).toContain('LAB_PATH_UNSAFE');
    expect(mustGit(stableDir, ['remote', 'get-url', '--push', 'origin'])).toBe(stablePushBefore);
    const cdStatus = runLab(['status', 'cd-lab', '--json'], env);
    expect(cdStatus.status).toBe(0);
    expect(JSON.parse(cdStatus.stdout).lab.push_locked).toBe(false);

    // 4. Lab directory existing without repo/.git fails closed instead of hitting enclosing repo
    const brokenLabDir = path.join(env.GSTACK_LABS_ROOT!, 'broken-lab');
    fs.mkdirSync(path.join(brokenLabDir, 'repo'), { recursive: true });
    const brokenOn = runLab(['on', 'broken-lab', '--skip-setup'], env);
    expect(brokenOn.status).toBe(EXIT.refused);
    expect(brokenOn.stderr).toContain('LAB_PATH_UNSAFE');
  });

  test('orphaned .reap recovers, global post-checkout does not fire on init, duplicate hooksPath heals, and status.showUntrackedFiles=no still blocks remove', () => {
    const tmp = mkTmp('gstack-lab-p2-edge-');
    const { stableDir } = makeFakeStableGstack(tmp);
    const globalHooksDir = path.join(tmp, 'global-hooks');
    fs.mkdirSync(globalHooksDir, { recursive: true });
    const hookMarker = path.join(tmp, 'post-checkout-fired');
    fs.writeFileSync(
      path.join(globalHooksDir, 'post-checkout'),
      `#!/usr/bin/env bash\ntouch ${JSON.stringify(hookMarker)}\n`,
      { mode: 0o755 },
    );
    const globalGitCfg = path.join(tmp, 'gitconfig');
    fs.writeFileSync(globalGitCfg, `[core]\n\thooksPath = ${globalHooksDir}\n[status]\n\tshowUntrackedFiles = no\n`);

    const env = makeSandboxEnv(tmp, stableDir, { GIT_CONFIG_GLOBAL: globalGitCfg });

    // Orphaned dead-PID lock + orphaned dead-PID .reap file recover cleanly
    fs.mkdirSync(env.GSTACK_LABS_ROOT!, { recursive: true });
    fs.writeFileSync(path.join(env.GSTACK_LABS_ROOT!, '.exp-reap.lock'), JSON.stringify({ pid: 999_999_999, token: 'dead' }) + '\n', { mode: 0o600 });
    fs.writeFileSync(path.join(env.GSTACK_LABS_ROOT!, '.exp-reap.lock.reap'), JSON.stringify({ pid: 999_999_999 }) + '\n', { mode: 0o600 });

    const initRes = runLab(['init', 'exp-reap', '--skip-setup', '--json'], env);
    expect(initRes.status).toBe(0);
    const data = JSON.parse(initRes.stdout);

    // Global post-checkout hook did NOT fire during init
    expect(fs.existsSync(hookMarker)).toBe(false);

    // Duplicate core.hooksPath entries self-heal on gstack-lab on
    mustGit(data.repo, ['config', '--local', '--add', 'core.hooksPath', '/tmp/bogus-hooks'], env);
    expect(runLab(['on', 'exp-reap', '--skip-setup'], env).status).toBe(0);
    expect(JSON.parse(runLab(['status', 'exp-reap', '--json'], env).stdout).lab.push_locked).toBe(true);

    // Untracked file still refuses remove even with status.showUntrackedFiles = no
    fs.writeFileSync(path.join(data.repo, 'untracked-work.txt'), 'keep\n');
    const rmRes = runLab(['remove', 'exp-reap'], env);
    expect(rmRes.status).toBe(EXIT.refused);
    expect(rmRes.stderr).toContain('LAB_UNCOMMITTED_OR_AHEAD');
  });

  test('Claude-only lab preserves CODEX_HOME, status --json hides stale GSTACK_LAB_HEAD on stable, and unsafe bundle ref is rejected', () => {
    const tmp = mkTmp('gstack-lab-p2-misc-');
    const { stableDir } = makeFakeStableGstack(tmp);
    const env = makeSandboxEnv(tmp, stableDir, { CODEX_HOME: '/user/codex' });

    // Claude-only lab leaves CODEX_HOME inherited
    const onClaude = JSON.parse(runLab(['on', 'claude-only', '--host', 'claude', '--skip-setup', '--json'], env).stdout);
    expect(onClaude.codex_home_isolated).toBe(false);
    const codexCheck = spawnSync('bash', ['-c', `set -euo pipefail; . "${onClaude.launch_file}"; echo "$CODEX_HOME"`], { env, encoding: 'utf8', timeout: 15_000 });
    expect(codexCheck.status).toBe(0);
    expect(codexCheck.stdout.trim()).toBe('/user/codex');

    // status --json does not leak GSTACK_LAB_HEAD when channel is stable
    const stRes = runLab(['status', '--json'], { ...env, [LAB_ACTIVE_ENV]: 'off', [LAB_HEAD_ENV]: 'd'.repeat(40) });
    expect(stRes.status).toBe(0);
    const st = JSON.parse(stRes.stdout);
    expect(st.channel).toBe('stable');
    expect(st.active_lab).toBeNull();
    expect(st.active_head).toBeNull();

    // Crafted bundle with colon refspec fails closed on init
    const bundlePath = path.join(tmp, 'crafted.bundle');
    const headSha = mustGit(stableDir, ['rev-parse', 'HEAD']);
    fs.writeFileSync(bundlePath, `# v2 git bundle\n${headSha} refs/heads/x:refs/heads/pwned\n\n`);
    const badInit = runLab(['init', 'bad-bundle', '--from', bundlePath, '--skip-setup'], env);
    expect(badInit.status).not.toBe(0);
    expect(badInit.stderr).toContain('LAB_BUNDLE_INVALID');
  });
});

describe('Pass 3 containment, lock, list, and redact-loop regressions', () => {
  test('symlinked .git/config and core.worktree escape fail closed without mutating external repos', () => {
    const tmp = mkTmp('gstack-lab-p3-gitcfg-');
    const { stableDir } = makeFakeStableGstack(tmp);
    const env = makeSandboxEnv(tmp, stableDir);
    const stableCfgBefore = fs.readFileSync(path.join(stableDir, '.git', 'config'), 'utf8');

    const initCfg = JSON.parse(runLab(['init', 'exp-cfg', '--skip-setup', '--json'], env).stdout);
    fs.rmSync(path.join(initCfg.repo, '.git', 'config'));
    fs.symlinkSync(path.join(stableDir, '.git', 'config'), path.join(initCfg.repo, '.git', 'config'));
    const cfgOn = runLab(['on', 'exp-cfg', '--skip-setup'], env);
    expect(cfgOn.status).toBe(EXIT.refused);
    expect(cfgOn.stderr).toContain('LAB_PATH_UNSAFE');
    expect(fs.readFileSync(path.join(stableDir, '.git', 'config'), 'utf8')).toBe(stableCfgBefore);

    // core.worktree escape fails closed on run --reload without mutating external directory
    const initWt = JSON.parse(runLab(['init', 'exp-cwt', '--skip-setup', '--json'], env).stdout);
    const victimDir = path.join(tmp, 'victim-wt');
    fs.mkdirSync(victimDir, { recursive: true });
    fs.writeFileSync(path.join(victimDir, 'README.md'), 'VICTIM_UNTOUCHED\n');
    mustGit(initWt.repo, ['config', '--local', 'core.worktree', victimDir], env);
    const wtReload = runLab(['run', 'exp-cwt', '--reload', '--skip-setup', '--', 'true'], env);
    expect(wtReload.status).toBe(EXIT.refused);
    expect(wtReload.stderr).toContain('LAB_PATH_UNSAFE');
    expect(fs.readFileSync(path.join(victimDir, 'README.md'), 'utf8')).toBe('VICTIM_UNTOUCHED\n');
  });

  test('symlinked setup-state/.lab-setup-head and codex/skills fail closed without touching protected targets', () => {
    const tmp = mkTmp('gstack-lab-p3-children-');
    const { stableDir } = makeFakeStableGstack(tmp);
    const env = makeSandboxEnv(tmp, stableDir);
    const home = env.HOME!;
    const stableCfg = path.join(home, '.gstack', 'config.yaml');

    const initStamp = JSON.parse(runLab(['init', 'exp-stamp', '--skip-setup', '--json'], env).stdout);
    fs.symlinkSync(stableCfg, path.join(path.dirname(initStamp.repo), 'setup-state', '.lab-setup-head'));
    const stampOn = runLab(['on', 'exp-stamp', '--host', 'claude'], env);
    expect(stampOn.status).toBe(EXIT.refused);
    expect(stampOn.stderr).toContain('LAB_PATH_UNSAFE');
    expect(fs.readFileSync(stableCfg, 'utf8')).toBe('stable: true\n');

    const initCodex = JSON.parse(runLab(['init', 'exp-codex-sym', '--skip-setup', '--json'], env).stdout);
    const outsideTarget = path.join(tmp, 'outside-codex');
    fs.mkdirSync(outsideTarget, { recursive: true });
    fs.symlinkSync(outsideTarget, path.join(path.dirname(initCodex.repo), 'codex', 'skills'));
    const codexOn = runLab(['on', 'exp-codex-sym', '--host', 'codex'], env);
    expect(codexOn.status).toBe(EXIT.refused);
    expect(codexOn.stderr).toContain('LAB_PATH_UNSAFE');
    expect(fs.readdirSync(outsideTarget)).toEqual([]);
  });

  test('listLabNames ignores sibling regular-file repo, remove refuses linked worktree, symlinked lock fails closed, and redact subshell propagates exit code', () => {
    const tmp = mkTmp('gstack-lab-p3-misc-');
    const { stableDir } = makeFakeStableGstack(tmp);
    const env = makeSandboxEnv(tmp, stableDir);

    const healthy = JSON.parse(runLab(['init', 'exp-ok', '--skip-setup', '--json'], env).stdout);

    // Sibling dir with regular file named 'repo' must not crash list or status
    const bogusSibling = path.join(env.GSTACK_LABS_ROOT!, 'unrelated');
    fs.mkdirSync(bogusSibling, { recursive: true });
    fs.writeFileSync(path.join(bogusSibling, 'repo'), 'not-a-dir\n');
    expect(runLab(['status', 'exp-ok'], env).status).toBe(0);
    const listRes = runLab(['list', '--json'], env);
    expect(listRes.status).toBe(0);
    expect(JSON.parse(listRes.stdout).labs.map((l: { name: string }) => l.name)).toEqual(['exp-ok']);

    // Linked worktree created from lab repo refuses remove without --force
    const extraWt = path.join(tmp, 'lab-extra-wt');
    mustGit(healthy.repo, ['worktree', 'add', '-b', 'wt-extra', extraWt, 'HEAD'], env);
    const rmWt = runLab(['remove', 'exp-ok'], env);
    expect(rmWt.status).toBe(EXIT.refused);
    expect(rmWt.stderr).toContain('linked_worktrees=1');
    mustGit(healthy.repo, ['worktree', 'remove', '--force', extraWt], env);

    // Symlinked lock file fails closed with LAB_PATH_UNSAFE
    const lockTarget = path.join(tmp, 'lock-target');
    fs.writeFileSync(lockTarget, 'do-not-read\n');
    fs.symlinkSync(lockTarget, path.join(env.GSTACK_LABS_ROOT!, '.exp-symlock.lock'));
    const symLockRes = runLab(['init', 'exp-symlock', '--skip-setup'], env);
    expect(symLockRes.status).toBe(EXIT.refused);
    expect(symLockRes.stderr).toContain('LAB_PATH_UNSAFE');

    // Corrupt negative PID in .reap recovers after age grace or dead lock
    const reapFile = path.join(env.GSTACK_LABS_ROOT!, '.exp-negpid.lock.reap');
    fs.writeFileSync(path.join(env.GSTACK_LABS_ROOT!, '.exp-negpid.lock'), JSON.stringify({ pid: 999_999_999, token: 'dead' }) + '\n', { mode: 0o600 });
    fs.writeFileSync(reapFile, JSON.stringify({ pid: -5 }) + '\n', { mode: 0o600 });
    const oldTime = new Date(Date.now() - 10_000);
    fs.utimesSync(reapFile, oldTime, oldTime);
    expect(runLab(['init', 'exp-negpid', '--skip-setup'], env).status).toBe(0);

    // Documented subshell patch scan propagates non-zero exit status on unmatched glob
    const scanMissing = spawnSync('bash', ['-c', `(set -e; for f in "${tmp}/empty"/*.patch; do "${path.join(ROOT, 'bin', 'gstack-redact')}" --repo-visibility public --from-file "$f"; done)`], {
      env, encoding: 'utf8', timeout: 15_000,
    });
    expect(scanMissing.status).not.toBe(0);
  });

  test('inherited GSTACK_ROOT is redirected to lab repo in launch.env and run, preserved across lab switch, and restored on rollback', () => {
    const tmp = mkTmp('gstack-lab-gstack-root-');
    const { stableDir } = makeFakeStableGstack(tmp);
    const env = makeSandboxEnv(tmp, stableDir);
    fs.mkdirSync(path.join(stableDir, 'lib'), { recursive: true });
    const lab1 = JSON.parse(runLab(['init', 'exp-root-a', '--skip-setup', '--json'], env).stdout);
    const lab2 = JSON.parse(runLab(['init', 'exp-root-b', '--skip-setup', '--json'], env).stdout);
    fs.mkdirSync(path.join(lab1.repo, 'lib'), { recursive: true });

    // 1. gstack-lab run redirects inherited stable GSTACK_ROOT to lab repo
    const runOut = runLab(['run', 'exp-root-a', '--skip-setup', '--', 'bash', '-c', 'printf "%s|%s\n" "$GSTACK_ROOT" "$GSTACK_LAB_PREV_ROOT"'], {
      ...env,
      GSTACK_ROOT: stableDir,
    });
    expect(runOut.status).toBe(0);
    expect(runOut.stdout.trim()).toBe(`${lab1.repo}|${stableDir}`);

    // 2. launch.env redirects exported GSTACK_ROOT, lab1->lab2 switch preserves original stable GSTACK_ROOT, rollback restores it
    const roundtrip = spawnSync('bash', ['-c', [
      'set -euo pipefail',
      `export GSTACK_ROOT="${stableDir}"`,
      `. "${lab1.launch_file}"`,
      'printf "L1:%s|%s\n" "$GSTACK_ROOT" "$GSTACK_LAB_PREV_ROOT"',
      '[ -d "${GSTACK_ROOT:-/-}/bin" ] && [ -d "$GSTACK_ROOT/lib" ] && echo "PRELUDE:$GSTACK_ROOT"',
      `. "${lab2.launch_file}"`,
      'printf "L2:%s|%s\n" "$GSTACK_ROOT" "$GSTACK_LAB_PREV_ROOT"',
      `. "${lab2.rollback_file}"`,
      'printf "RB:%s|%s\n" "${GSTACK_ROOT:-<unset>}" "${GSTACK_LAB_PREV_ROOT:-<unset>}"',
    ].join('\n')], { env, encoding: 'utf8', timeout: 15_000 });
    expect(roundtrip.status).toBe(0);
    expect(roundtrip.stdout.trim().split('\n')).toEqual([
      `L1:${lab1.repo}|${stableDir}`,
      `PRELUDE:${lab1.repo}`,
      `L2:${lab2.repo}|${stableDir}`,
      `RB:${stableDir}|<unset>`,
    ]);

    // 3. When GSTACK_ROOT started unset, rollback leaves it unset; fallback rollback unsets lab root and keeps non-lab root
    const unsetTrip = spawnSync('bash', ['-c', [
      'set -euo pipefail',
      'unset GSTACK_ROOT',
      `. "${lab1.launch_file}"`,
      'printf "ON:%s\n" "$GSTACK_ROOT"',
      `. "${lab1.rollback_file}"`,
      'printf "OFF:%s\n" "${GSTACK_ROOT-<unset>}"',
      `export GSTACK_ROOT="${lab1.repo}"`,
      `. "${lab1.rollback_file}"`,
      'printf "FB_LAB:%s\n" "${GSTACK_ROOT-<unset>}"',
      `export GSTACK_ROOT="${stableDir}"`,
      `. "${lab1.rollback_file}"`,
      'printf "FB_STABLE:%s\n" "${GSTACK_ROOT-<unset>}"',
    ].join('\n')], { env, encoding: 'utf8', timeout: 15_000 });
    expect(unsetTrip.status).toBe(0);
    expect(unsetTrip.stdout.trim().split('\n')).toEqual([
      `ON:${lab1.repo}`,
      'OFF:<unset>',
      'FB_LAB:<unset>',
      `FB_STABLE:${stableDir}`,
    ]);
  });

  test('Codex lab sets GSTACK_ROOT to codex/skills/gstack when populated, rejects symlinked codex/skills/gstack, and surfaces setup spawn errors', () => {
    const tmp = mkTmp('gstack-lab-codex-root-');
    const { stableDir } = makeFakeStableGstack(tmp);
    const env = makeSandboxEnv(tmp, stableDir);
    const codexLab = JSON.parse(runLab(['init', 'exp-codex-rt', '--skip-setup', '--json'], env).stdout);
    const codexRoot = path.join(path.dirname(codexLab.repo), 'codex', 'skills', 'gstack');
    fs.mkdirSync(path.join(codexRoot, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(codexRoot, 'lib'), { recursive: true });

    // Codex host prefers <lab>/codex/skills/gstack over <lab>/repo in both launch.env and run
    const onCodex = JSON.parse(runLab(['on', 'exp-codex-rt', '--host', 'codex', '--skip-setup', '--json'], env).stdout);
    expect(fs.readFileSync(onCodex.launch_file, 'utf8')).toContain(`export GSTACK_ROOT='${codexRoot}'`);
    const runCodex = runLab(['run', 'exp-codex-rt', '--host', 'codex', '--skip-setup', '--', 'bash', '-c', 'printf "%s" "$GSTACK_ROOT"'], {
      ...env,
      GSTACK_ROOT: stableDir,
    });
    expect(runCodex.status).toBe(0);
    expect(runCodex.stdout.trim()).toBe(codexRoot);

    // Fallback rollback clears codex/skills/gstack GSTACK_ROOT as well
    const fb = spawnSync('bash', ['-c', `export GSTACK_ROOT="${codexRoot}"; . "${onCodex.rollback_file}"; printf "%s" "${'${GSTACK_ROOT-<unset>}'}"`], {
      env, encoding: 'utf8', timeout: 15_000,
    });
    expect(fb.status).toBe(0);
    expect(fb.stdout.trim()).toBe('<unset>');

    // Claude-only lab without codex/skills keeps GSTACK_ROOT on <lab>/repo
    const claudeLab = JSON.parse(runLab(['init', 'exp-claude-rt', '--host', 'claude', '--skip-setup', '--json'], env).stdout);
    expect(fs.readFileSync(claudeLab.launch_file, 'utf8')).toContain(`export GSTACK_ROOT='${claudeLab.repo}'`);

    // Symlinked codex/skills/gstack escaping lab dir fails closed with LAB_PATH_UNSAFE
    const symLab = JSON.parse(runLab(['init', 'exp-codex-gstack-sym', '--skip-setup', '--json'], env).stdout);
    const outside = path.join(tmp, 'outside-codex-gstack');
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(path.join(path.dirname(symLab.repo), 'codex', 'skills'), { recursive: true });
    fs.symlinkSync(outside, path.join(path.dirname(symLab.repo), 'codex', 'skills', 'gstack'));
    const symRes = runLab(['on', 'exp-codex-gstack-sym', '--host', 'codex', '--skip-setup'], env);
    expect(symRes.status).toBe(EXIT.refused);
    expect(symRes.stderr).toContain('LAB_PATH_UNSAFE');

    // Non-executable setup script surfaces spawn error message in LAB_SETUP_FAILED
    const eaccesLab = JSON.parse(runLab(['init', 'exp-eacces', '--skip-setup', '--json'], env).stdout);
    fs.chmodSync(path.join(eaccesLab.repo, 'setup'), 0o644);
    const failRes = runLab(['on', 'exp-eacces', '--host', 'claude'], env);
    expect(failRes.status).toBe(EXIT.fail);
    expect(failRes.stderr).toContain('LAB_SETUP_FAILED');
    expect(failRes.stderr).toMatch(/EACCES|permission denied/i);
  });
});
