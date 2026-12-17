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
  return spawnSync('bun', ['--no-env-file', '--config=/dev/null', LAB_BIN, ...args], {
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
      const res = spawnSync('bun', ['--no-env-file', '--config=/dev/null', SHIP_QUEUE_BIN, subcmd], {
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
