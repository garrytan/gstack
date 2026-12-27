import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync } from 'child_process';
import { createHash } from 'crypto';
import { runBashScript } from './helpers/bash-script';

const ROOT = path.resolve(import.meta.dir, '..');
const SETTINGS_HOOK = path.join(ROOT, 'bin', 'gstack-settings-hook');
const SESSION_UPDATE = path.join(ROOT, 'bin', 'gstack-session-update');
const TEAM_INIT = path.join(ROOT, 'bin', 'gstack-team-init');

function mkTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-team-test-'));
}

function run(cmd: string, opts: { cwd?: string; env?: Record<string, string> } = {}): { stdout: string; stderr: string; exitCode: number } {
  try {
    const stdout = execSync(cmd, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      encoding: 'utf-8',
      timeout: 10000,
    });
    return { stdout, stderr: '', exitCode: 0 };
  } catch (e: any) {
    return { stdout: e.stdout || '', stderr: e.stderr || '', exitCode: e.status ?? 1 };
  }
}

describe('gstack-settings-hook', () => {
  let tmpDir: string;
  let settingsFile: string;

  beforeEach(() => {
    tmpDir = mkTmpDir();
    settingsFile = path.join(tmpDir, 'settings.json');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('add creates settings.json if missing', () => {
    const result = run(`${SETTINGS_HOOK} add /path/to/gstack-session-update`, {
      env: { GSTACK_SETTINGS_FILE: settingsFile },
    });
    expect(result.exitCode).toBe(0);
    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
    expect(settings.hooks.SessionStart).toHaveLength(1);
    expect(settings.hooks.SessionStart[0].hooks[0].command).toBe('/path/to/gstack-session-update');
  });

  test('add preserves existing settings', () => {
    fs.writeFileSync(settingsFile, JSON.stringify({ effortLevel: 'high', permissions: { defaultMode: 'auto' } }, null, 2));
    const result = run(`${SETTINGS_HOOK} add /path/to/gstack-session-update`, {
      env: { GSTACK_SETTINGS_FILE: settingsFile },
    });
    expect(result.exitCode).toBe(0);
    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
    expect(settings.effortLevel).toBe('high');
    expect(settings.permissions.defaultMode).toBe('auto');
    expect(settings.hooks.SessionStart).toHaveLength(1);
  });

  test('add deduplicates (running twice does not double-add)', () => {
    run(`${SETTINGS_HOOK} add /path/to/gstack-session-update`, {
      env: { GSTACK_SETTINGS_FILE: settingsFile },
    });
    run(`${SETTINGS_HOOK} add /path/to/gstack-session-update`, {
      env: { GSTACK_SETTINGS_FILE: settingsFile },
    });
    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
    expect(settings.hooks.SessionStart).toHaveLength(1);
  });

  test('remove removes the hook', () => {
    run(`${SETTINGS_HOOK} add /path/to/gstack-session-update`, {
      env: { GSTACK_SETTINGS_FILE: settingsFile },
    });
    const result = run(`${SETTINGS_HOOK} remove /path/to/gstack-session-update`, {
      env: { GSTACK_SETTINGS_FILE: settingsFile },
    });
    expect(result.exitCode).toBe(0);
    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
    expect(settings.hooks).toBeUndefined();
  });

  test('remove exits 1 when settings.json does not exist', () => {
    const result = run(`${SETTINGS_HOOK} remove /path/to/gstack-session-update`, {
      env: { GSTACK_SETTINGS_FILE: settingsFile },
    });
    expect(result.exitCode).toBe(1);
  });

  test('remove preserves other hooks', () => {
    fs.writeFileSync(settingsFile, JSON.stringify({
      hooks: {
        SessionStart: [
          { hooks: [{ type: 'command', command: '/path/to/gstack-session-update' }] },
          { hooks: [{ type: 'command', command: '/other/hook' }] },
        ],
      },
    }, null, 2));
    run(`${SETTINGS_HOOK} remove /path/to/gstack-session-update`, {
      env: { GSTACK_SETTINGS_FILE: settingsFile },
    });
    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
    expect(settings.hooks.SessionStart).toHaveLength(1);
    expect(settings.hooks.SessionStart[0].hooks[0].command).toBe('/other/hook');
  });

  test('atomic write (no partial file on success)', () => {
    run(`${SETTINGS_HOOK} add /path/to/gstack-session-update`, {
      env: { GSTACK_SETTINGS_FILE: settingsFile },
    });
    // .tmp file should not exist after successful write
    expect(fs.existsSync(settingsFile + '.tmp')).toBe(false);
    // File should be valid JSON
    expect(() => JSON.parse(fs.readFileSync(settingsFile, 'utf-8'))).not.toThrow();
  });
});

describe('gstack-session-update', () => {
  let tmpDir: string;
  let gstackDir: string;
  let stateDir: string;

  beforeEach(() => {
    tmpDir = mkTmpDir();
    gstackDir = path.join(tmpDir, 'gstack');
    stateDir = path.join(tmpDir, 'state');
    fs.mkdirSync(gstackDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    // Init a git repo to pass the .git guard
    execSync('git init', { cwd: gstackDir, timeout: 30_000 });
    execSync('git commit --allow-empty -m "init"', { cwd: gstackDir, timeout: 30_000 });
    fs.writeFileSync(path.join(gstackDir, 'VERSION'), '0.1.0');

    // Create a minimal gstack-config that returns auto_upgrade=true
    const binDir = path.join(gstackDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'gstack-config'), '#!/bin/bash\necho "true"');
    fs.chmodSync(path.join(binDir, 'gstack-config'), 0o755);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('exits 0 when .git is missing', () => {
    fs.rmSync(path.join(gstackDir, '.git'), { recursive: true });
    const result = run(SESSION_UPDATE, {
      env: { GSTACK_DIR: gstackDir, GSTACK_STATE_DIR: stateDir },
    });
    expect(result.exitCode).toBe(0);
  });

  test('exits 0 when auto_upgrade is not true', () => {
    // Override gstack-config to return false
    fs.writeFileSync(path.join(gstackDir, 'bin', 'gstack-config'), '#!/bin/bash\necho "false"');
    const result = run(SESSION_UPDATE, {
      env: { GSTACK_DIR: gstackDir, GSTACK_STATE_DIR: stateDir },
    });
    expect(result.exitCode).toBe(0);
  });

  test('throttle: skips when checked recently', () => {
    // Write a recent throttle timestamp
    const throttleFile = path.join(stateDir, '.last-session-update');
    fs.writeFileSync(throttleFile, String(Math.floor(Date.now() / 1000)));

    const result = run(SESSION_UPDATE, {
      env: { GSTACK_DIR: gstackDir, GSTACK_STATE_DIR: stateDir },
    });
    expect(result.exitCode).toBe(0);
    // No log file should be created (throttled before forking)
  });

  test('always exits 0 (non-fatal)', () => {
    // Even with a broken setup, should exit 0
    const result = run(SESSION_UPDATE, {
      env: { GSTACK_DIR: '/nonexistent/path', GSTACK_STATE_DIR: stateDir },
    });
    expect(result.exitCode).toBe(0);
  });
});

describe('gstack-team-init', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkTmpDir();
    execSync('git init', { cwd: tmpDir, timeout: 30_000 });
    execSync('git commit --allow-empty -m "init"', { cwd: tmpDir, timeout: 30_000 });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('errors without a mode argument', () => {
    const result = run(TEAM_INIT, { cwd: tmpDir });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('Usage');
  });

  // Value: protects=asking for help never sets up the repository, in any argument position; fails_when=a mode before --help runs, or --help alone is an error;
  // why_new=`required --help` wrote CLAUDE.md, a hook and settings.json into the caller's project; seam=none; no_claim=the wording of the help
  test.each(['--help', '-h', 'required --help', 'optional -h', 'section required --help'])('%s prints the usage, exits 0 and changes nothing', (args) => {
    const result = run(`${TEAM_INIT} ${args}`, { cwd: tmpDir });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('gstack-team-init required');
    expect(run('git status --porcelain --ignored', { cwd: tmpDir }).stdout).toBe('');
  });

  test('errors outside a git repo', () => {
    const nonGitDir = mkTmpDir();
    const result = run(`${TEAM_INIT} optional`, { cwd: nonGitDir });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('not in a git repository');
    fs.rmSync(nonGitDir, { recursive: true, force: true });
  });

  test('optional: creates CLAUDE.md with recommended section', () => {
    const result = run(`${TEAM_INIT} optional`, { cwd: tmpDir });
    expect(result.exitCode).toBe(0);
    const claude = fs.readFileSync(path.join(tmpDir, 'CLAUDE.md'), 'utf-8');
    expect(claude).toContain('## gstack (recommended)');
    expect(claude).toContain('./setup --team');
  });

  test('required: creates CLAUDE.md with required section', () => {
    const result = run(`${TEAM_INIT} required`, { cwd: tmpDir });
    expect(result.exitCode).toBe(0);
    const claude = fs.readFileSync(path.join(tmpDir, 'CLAUDE.md'), 'utf-8');
    expect(claude).toContain('## gstack (REQUIRED');
    expect(claude).toMatch(/if it is missing, stop/i);
  });

  test('required: creates enforcement hook', () => {
    run(`${TEAM_INIT} required`, { cwd: tmpDir });
    const hookPath = path.join(tmpDir, '.claude', 'hooks', 'check-gstack.cjs');
    expect(fs.existsSync(hookPath)).toBe(true);
    const hook = fs.readFileSync(hookPath, 'utf-8');
    expect(hook).toContain('BLOCKED: gstack is not installed');
    // Should be executable
    const stat = fs.statSync(hookPath);
    expect(stat.mode & 0o111).toBeGreaterThan(0);
  });

  test('required: creates project settings.json with PreToolUse hook', () => {
    run(`${TEAM_INIT} required`, { cwd: tmpDir });
    const settingsPath = path.join(tmpDir, '.claude', 'settings.json');
    expect(fs.existsSync(settingsPath)).toBe(true);
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    expect(settings.hooks.PreToolUse).toHaveLength(1);
    // C7 (#2229): Copilot CLI's skill tool is lowercase `skill`; Claude-format
    // matchers fire when an alternation token equals the runtime tool name.
    expect(settings.hooks.PreToolUse[0].matcher.split('|').sort()).toEqual(['Skill', 'skill']);
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toContain('check-gstack');
  });

  test('required: a Skill-only entry from an older team-init is upgraded, not duplicated (C7)', () => {
    const settingsPath = path.join(tmpDir, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ hooks: { PreToolUse: [
      { matcher: 'Bash', hooks: [{ type: 'command', command: 'my-own-hook' }] },
      { matcher: 'Skill', hooks: [{ type: 'command', command: '"$CLAUDE_PROJECT_DIR/.claude/hooks/check-gstack.sh"' }] },
    ] } }));
    run(`${TEAM_INIT} required`, { cwd: tmpDir });
    run(`${TEAM_INIT} required`, { cwd: tmpDir });
    const pre = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')).hooks.PreToolUse;
    expect(pre.map((e: { matcher: string }) => e.matcher)).toEqual(['Bash', 'Skill|skill']);
  });

  const registeredCommand = () => {
    const pre = JSON.parse(fs.readFileSync(path.join(tmpDir, '.claude', 'settings.json'), 'utf-8')).hooks.PreToolUse;
    return pre.flatMap((e: { hooks: { command: string }[] }) => e.hooks.map(h => h.command)).find((c: string) => c.includes('check-gstack'));
  };

  test('required: the registered command is shell-neutral (no shell variable syntax, node reads CLAUDE_PROJECT_DIR)', () => {
    run(`${TEAM_INIT} required`, { cwd: tmpDir });
    const command = registeredCommand();
    expect(command).toStartWith('node -e "');
    expect(command).toContain('process.env.CLAUDE_PROJECT_DIR');
    expect(command).toContain('check-gstack.cjs');
    expect(command).not.toContain('$');
    expect(command).not.toContain('%');
    expect(command).not.toContain('.sh');
  });

  test('required: the registered command, run from another directory, allows when gstack resolves and denies when not', () => {
    run(`${TEAM_INIT} required`, { cwd: tmpDir });
    const command = registeredCommand();
    const home = mkTmpDir();
    const elsewhere = mkTmpDir();
    const hook = (env: Record<string, string>) => {
      const r = Bun.spawnSync(['sh', '-c', command], { cwd: elsewhere, env: { PATH: process.env.PATH!, CLAUDE_PROJECT_DIR: tmpDir, ...env }, timeout: 10_000 });
      return { code: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString() };
    };
    try {
      const denied = hook({ HOME: home });
      expect(denied.code).toBe(2);
      expect(JSON.parse(denied.out).hookSpecificOutput.permissionDecision).toBe('deny');
      expect(denied.err).toContain('BLOCKED: gstack is not installed globally.');

      expect(hook({ HOME: home, GSTACK_ROOT: path.join(ROOT) })).toEqual({ code: 0, out: '{}', err: '' });
      fs.mkdirSync(path.join(home, '.codex', 'skills', 'gstack', 'bin'), { recursive: true });
      expect(hook({ HOME: home })).toEqual({ code: 0, out: '{}', err: '' });
      // No HOME (a Windows hook runner): USERPROFILE is next.
      expect(hook({ USERPROFILE: home })).toEqual({ code: 0, out: '{}', err: '' });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  test('required: re-running over a legacy .sh registration leaves exactly one handler and removes the tracked .sh', () => {
    const hooksDir = path.join(tmpDir, '.claude', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(path.join(hooksDir, 'check-gstack.sh'), '#!/bin/bash\necho "{}"\n', { mode: 0o755 });
    const legacy = { type: 'command', command: '"$CLAUDE_PROJECT_DIR/.claude/hooks/check-gstack.sh"' };
    fs.writeFileSync(path.join(tmpDir, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [
      { matcher: 'Skill', hooks: [{ type: 'command', command: 'team-audit' }, legacy] },
      { matcher: 'Skill|skill', hooks: [legacy] },
      { matcher: 'Bash', hooks: [{ type: 'command', command: 'my-own-hook' }] },
    ] } }));
    execSync('git add .claude && git commit -q -m legacy', { cwd: tmpDir, timeout: 30_000 });

    const first = run(`${TEAM_INIT} required`, { cwd: tmpDir });
    expect(first.exitCode).toBe(0);
    expect(fs.existsSync(path.join(hooksDir, 'check-gstack.sh'))).toBe(false);
    expect(first.stdout).toMatch(/git add .*\.claude\/hooks\/check-gstack\.sh/);
    run(`${TEAM_INIT} required`, { cwd: tmpDir });

    const pre = JSON.parse(fs.readFileSync(path.join(tmpDir, '.claude', 'settings.json'), 'utf-8')).hooks.PreToolUse;
    expect(pre).toEqual([
      { matcher: 'Skill|skill', hooks: [{ type: 'command', command: 'team-audit' }, { type: 'command', command: registeredCommand(), onFailure: 'block' }] },
      { matcher: 'Bash', hooks: [{ type: 'command', command: 'my-own-hook' }] },
    ]);
    expect(registeredCommand()).not.toContain('$');
  });

  test('required: without bun the legacy .sh stays, since nothing re-registers its replacement', () => {
    const hooksDir = path.join(tmpDir, '.claude', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(path.join(hooksDir, 'check-gstack.sh'), '#!/bin/bash\necho "{}"\n', { mode: 0o755 });
    const bin = mkTmpDir();
    try {
      for (const tool of ['git', 'bash', 'cat', 'mkdir', 'chmod', 'grep', 'dirname', 'rm']) {
        const real = execSync(`command -v ${tool}`, { encoding: 'utf-8', shell: '/bin/bash' }).trim();
        fs.symlinkSync(real, path.join(bin, tool));
      }
      const r = run(`${bin}/bash ${TEAM_INIT} required`, { cwd: tmpDir, env: { PATH: bin } });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toContain('bun not found');
      expect(fs.existsSync(path.join(hooksDir, 'check-gstack.sh'))).toBe(true);
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });

  test('idempotent: running twice does not duplicate CLAUDE.md section', () => {
    run(`${TEAM_INIT} optional`, { cwd: tmpDir });
    const first = fs.readFileSync(path.join(tmpDir, 'CLAUDE.md'), 'utf-8');
    const second = run(`${TEAM_INIT} optional`, { cwd: tmpDir });
    expect(second.exitCode).toBe(0);
    expect(second.stdout).toContain('already up to date');
    const claude = fs.readFileSync(path.join(tmpDir, 'CLAUDE.md'), 'utf-8');
    expect(claude).toBe(first);
    const matches = claude.match(/## gstack/g);
    expect(matches).toHaveLength(1);
  });

  test('stamped CLAUDE.md names no command that is gone, and wraps block in hash markers (#5071)', () => {
    for (const mode of ['optional', 'required'] as const) {
      const repo = mkTmpDir();
      try {
        execSync('git init -q', { cwd: repo, timeout: 30_000 });
        const r = run(`${TEAM_INIT} ${mode}`, { cwd: repo });
        expect(r.exitCode).toBe(0);
        const claude = fs.readFileSync(path.join(repo, 'CLAUDE.md'), 'utf-8');
        expect(claude).toMatch(/^<!-- gstack:begin team-init hash:[0-9a-f]{40,64} -->$/m);
        expect(claude).toMatch(/^<!-- gstack:end team-init -->$/m);
        expect(claude).not.toMatch(/(?<![a-z0-9-])\/ship\b/);
      } finally {
        fs.rmSync(repo, { recursive: true, force: true });
      }
    }
  });

  test('refreshes an unmodified marked block in place (stale release or mode switch) while preserving surrounding content (#5071)', () => {
    const oldBody = '## gstack (REQUIRED — global install)\n\nOld release text naming /ship and /browse.';
    const oldHash = execSync('git hash-object --stdin', {
      cwd: tmpDir,
      input: oldBody + '\n',
      encoding: 'utf-8',
      timeout: 30_000,
    }).trim();
    fs.writeFileSync(
      path.join(tmpDir, 'CLAUDE.md'),
      `# Team Repo\n\nIntro before block.\n\n<!-- gstack:begin team-init hash:${oldHash} -->\n${oldBody}\n<!-- gstack:end team-init -->\n\nFooter after block.\n`,
    );

    const refreshed = run(`${TEAM_INIT} required`, { cwd: tmpDir });
    expect(refreshed.exitCode).toBe(0);
    expect(refreshed.stdout).toContain('updated gstack required section');
    const afterRequired = fs.readFileSync(path.join(tmpDir, 'CLAUDE.md'), 'utf-8');
    expect(afterRequired).toContain('# Team Repo\n\nIntro before block.');
    expect(afterRequired).toContain('Footer after block.');
    expect(afterRequired).toContain('./setup --team');
    expect(afterRequired).not.toContain('Old release text');

    // Switching modes (required -> optional) refreshes CLAUDE.md AND removes the managed enforcement hook
    // while preserving unrelated hooks in .claude/settings.json.
    const settingsPath = path.join(tmpDir, '.claude', 'settings.json');
    const s = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    s.hooks.PreToolUse.push({ matcher: 'Bash', hooks: [{ type: 'command', command: 'keep-me' }] });
    s.hooks.PreToolUse[0].hooks.unshift({ type: 'command', command: 'team-audit' });
    fs.writeFileSync(settingsPath, JSON.stringify(s, null, 2) + '\n');

    const switched = run(`${TEAM_INIT} optional`, { cwd: tmpDir });
    expect(switched.exitCode).toBe(0);
    expect(switched.stdout).toContain('updated gstack optional section');
    expect(switched.stdout).toContain('removed check-gstack PreToolUse hook');
    const afterOptional = fs.readFileSync(path.join(tmpDir, 'CLAUDE.md'), 'utf-8');
    expect(afterOptional).toContain('## gstack (recommended)');
    expect(afterOptional).toContain('Footer after block.');
    expect(afterOptional.match(/<!-- gstack:begin team-init/g)).toHaveLength(1);
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'hooks', 'check-gstack.cjs'))).toBe(false);
    const afterSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    expect(afterSettings.hooks.PreToolUse).toEqual([
      { matcher: 'Skill|skill', hooks: [{ type: 'command', command: 'team-audit' }] },
      { matcher: 'Bash', hooks: [{ type: 'command', command: 'keep-me' }] },
    ]);
  });

  test('required -> optional refuses without bun before mutating CLAUDE.md or deleting check-gstack.cjs (#5071)', () => {
    run(`${TEAM_INIT} required`, { cwd: tmpDir });
    const claudeBefore = fs.readFileSync(path.join(tmpDir, 'CLAUDE.md'), 'utf-8');
    const hookPath = path.join(tmpDir, '.claude', 'hooks', 'check-gstack.cjs');
    const bin = mkTmpDir();
    try {
      for (const tool of ['git', 'bash', 'cat', 'mkdir', 'chmod', 'grep', 'dirname', 'rm']) {
        const real = execSync(`command -v ${tool}`, { encoding: 'utf-8', shell: '/bin/bash', timeout: 10_000 }).trim();
        fs.symlinkSync(real, path.join(bin, tool));
      }
      const r = run(`${bin}/bash ${TEAM_INIT} optional`, { cwd: tmpDir, env: { PATH: bin } });
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr).toContain('without bun');
      expect(fs.readFileSync(path.join(tmpDir, 'CLAUDE.md'), 'utf-8')).toBe(claudeBefore);
      expect(fs.existsSync(hookPath)).toBe(true);
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });

  test('optional mode refuses custom matchers, keeps customized hooks, and ignores unregistered hooks (#5071)', () => {
    // 1. Unregistered hook file with no .claude/settings.json registration stays untouched
    const hookDir = path.join(tmpDir, '.claude', 'hooks');
    const hookPath = path.join(hookDir, 'check-gstack.cjs');
    fs.mkdirSync(hookDir, { recursive: true });
    fs.writeFileSync(hookPath, '// local untracked script\n');
    const optClean = run(`${TEAM_INIT} optional`, { cwd: tmpDir });
    expect(optClean.exitCode).toBe(0);
    expect(fs.readFileSync(hookPath, 'utf-8')).toBe('// local untracked script\n');

    // 2. Switching to required installs the hook; customizing the matcher in settings.json causes optional to refuse cleanly
    const req = run(`${TEAM_INIT} required`, { cwd: tmpDir });
    expect(req.exitCode).toBe(0);
    const settingsPath = path.join(tmpDir, '.claude', 'settings.json');
    const claudeBefore = fs.readFileSync(path.join(tmpDir, 'CLAUDE.md'), 'utf-8');
    const settingsBefore = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    settingsBefore.hooks.PreToolUse[0].matcher = 'Bash';
    fs.writeFileSync(settingsPath, JSON.stringify(settingsBefore, null, 2) + '\n');
    const refused = run(`${TEAM_INIT} optional`, { cwd: tmpDir });
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain('custom check-gstack hook registration');
    expect(fs.readFileSync(path.join(tmpDir, 'CLAUDE.md'), 'utf-8')).toBe(claudeBefore);
    expect(fs.existsSync(hookPath)).toBe(true);

    // 3. Restoring Skill|skill matcher + customizing check-gstack.cjs: optional removes registration, updates CLAUDE.md, keeps customized script
    settingsBefore.hooks.PreToolUse[0].matcher = 'Skill|skill';
    fs.writeFileSync(settingsPath, JSON.stringify(settingsBefore, null, 2) + '\n');
    fs.appendFileSync(hookPath, '// custom org policy\n');
    const customOpt = run(`${TEAM_INIT} optional`, { cwd: tmpDir });
    expect(customOpt.exitCode).toBe(0);
    expect(customOpt.stdout).toContain('was customized');
    expect(fs.readFileSync(path.join(tmpDir, 'CLAUDE.md'), 'utf-8')).toContain('## gstack (recommended)');
    expect(fs.readFileSync(hookPath, 'utf-8')).toContain('// custom org policy');
    expect(fs.readFileSync(settingsPath, 'utf-8')).not.toContain('check-gstack');
  });

  test('optional mode rejects custom wrappers, preserves 0600 settings mode, keeps legacy .sh, and preflights unmarked CLAUDE.md (#5071)', () => {
    const req = run(`${TEAM_INIT} required`, { cwd: tmpDir });
    expect(req.exitCode).toBe(0);
    const settingsPath = path.join(tmpDir, '.claude', 'settings.json');
    const hookCjs = path.join(tmpDir, '.claude', 'hooks', 'check-gstack.cjs');
    const claudePath = path.join(tmpDir, 'CLAUDE.md');

    // 1. Custom Skill wrapper invoking check-gstack.cjs alongside custom policy must be refused untouched.
    const wrapperSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    wrapperSettings.hooks.PreToolUse[0].hooks[0].command = 'my-policy && ' + wrapperSettings.hooks.PreToolUse[0].hooks[0].command;
    fs.writeFileSync(settingsPath, JSON.stringify(wrapperSettings, null, 2) + '\n');
    const claudeBeforeWrapper = fs.readFileSync(claudePath, 'utf-8');
    const wrapRes = run(`${TEAM_INIT} optional`, { cwd: tmpDir });
    expect(wrapRes.exitCode).not.toBe(0);
    expect(wrapRes.stderr).toContain('custom check-gstack hook registration');
    expect(fs.readFileSync(settingsPath, 'utf-8')).toContain('my-policy');
    expect(fs.readFileSync(claudePath, 'utf-8')).toBe(claudeBeforeWrapper);
    expect(fs.existsSync(hookCjs)).toBe(true);

    // 2. Unmarked legacy required CLAUDE.md + registered hook: refuse BEFORE stripping .claude/settings.json hook.
    run(`${TEAM_INIT} required`, { cwd: tmpDir });
    // Restore exact generated settings + replace CLAUDE.md with legacy unmarked required section
    fs.writeFileSync(settingsPath, JSON.stringify({
      hooks: {
        PreToolUse: [{
          matcher: 'Skill|skill',
          hooks: [{ type: 'command', command: "node -e \"require(require('path').resolve(process.env.CLAUDE_PROJECT_DIR || '.', '.claude', 'hooks', 'check-gstack.cjs'))\"", onFailure: 'block' }],
        }],
      },
    }, null, 2) + '\n');
    const unmarkedReq = '# Team Repo\n\n## gstack (REQUIRED — global install)\n\nLegacy unmarked block.\n';
    fs.writeFileSync(claudePath, unmarkedReq);
    const unmarkedRes = run(`${TEAM_INIT} optional`, { cwd: tmpDir });
    expect(unmarkedRes.exitCode).not.toBe(0);
    expect(unmarkedRes.stderr).toContain('unmarked gstack section');
    expect(fs.readFileSync(settingsPath, 'utf-8')).toContain('check-gstack.cjs');
    expect(fs.existsSync(hookCjs)).toBe(true);
    expect(fs.readFileSync(claudePath, 'utf-8')).toBe(unmarkedReq);

    // 3. Preserves 0600 permissions on .claude/settings.json and ignores pre-existing .claude/settings.json.tmp;
    //    legacy .sh registration unregisters cleanly while leaving check-gstack.sh on disk.
    fs.unlinkSync(claudePath);
    run(`${TEAM_INIT} required`, { cwd: tmpDir });
    const legacyShPath = path.join(tmpDir, '.claude', 'hooks', 'check-gstack.sh');
    fs.writeFileSync(legacyShPath, '#!/bin/bash\necho "BLOCKED: gstack is not installed globally."\n# custom org check\n', { mode: 0o755 });
    fs.writeFileSync(settingsPath, JSON.stringify({
      hooks: {
        PreToolUse: [{
          matcher: 'Skill',
          hooks: [
            { type: 'command', command: '"$CLAUDE_PROJECT_DIR/.claude/hooks/check-gstack.sh"' },
            { type: 'command', command: 'keep-audit' },
          ],
        }],
      },
    }, null, 2) + '\n');
    fs.chmodSync(settingsPath, 0o600);
    const decoyTmp = settingsPath + '.tmp';
    fs.writeFileSync(decoyTmp, 'do-not-truncate\n');
    const downgradeRes = run(`${TEAM_INIT} optional`, { cwd: tmpDir });
    expect(downgradeRes.exitCode).toBe(0);
    expect(fs.statSync(settingsPath).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(decoyTmp, 'utf-8')).toBe('do-not-truncate\n');
    expect(fs.readFileSync(settingsPath, 'utf-8')).toContain('keep-audit');
    expect(fs.readFileSync(settingsPath, 'utf-8')).not.toContain('check-gstack');
    expect(fs.readFileSync(legacyShPath, 'utf-8')).toContain('# custom org check');
    expect(fs.readFileSync(claudePath, 'utf-8')).toContain('## gstack (recommended)');
  });

  test('leaves symlinked CLAUDE.md intact without replacing the symlink (#5071)', () => {
    const agentsPath = path.join(tmpDir, 'AGENTS.md');
    const claudePath = path.join(tmpDir, 'CLAUDE.md');
    fs.writeFileSync(agentsPath, '# Shared instructions\n');
    fs.symlinkSync('AGENTS.md', claudePath);

    const r = run(`${TEAM_INIT} optional`, { cwd: tmpDir });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('CLAUDE.md is a symlink');
    expect(fs.lstatSync(claudePath).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(claudePath)).toBe('AGENTS.md');
    expect(fs.readFileSync(agentsPath, 'utf-8')).toBe('# Shared instructions\n');
  });

  test('leaves hand-edited marked blocks, malformed markers, and unmarked ## gstack sections untouched (#5071)', () => {
    // 1. Hand-edited marked block (hash mismatch)
    run(`${TEAM_INIT} optional`, { cwd: tmpDir });
    const claudePath = path.join(tmpDir, 'CLAUDE.md');
    const edited = fs.readFileSync(claudePath, 'utf-8').replace(
      'This project uses',
      'Our custom team note. This project uses',
    );
    fs.writeFileSync(claudePath, edited);
    const rEdited = run(`${TEAM_INIT} required`, { cwd: tmpDir });
    expect(rEdited.exitCode).toBe(0);
    expect(rEdited.stdout).toContain('modified after gstack-team-init wrote it');
    expect(fs.readFileSync(claudePath, 'utf-8')).toBe(edited);

    // 2. Incomplete markers (missing end marker)
    const broken = '# P\n\n<!-- gstack:begin team-init hash:' + 'a'.repeat(40) + ' -->\n## gstack\n';
    fs.writeFileSync(claudePath, broken);
    const rBroken = run(`${TEAM_INIT} required`, { cwd: tmpDir });
    expect(rBroken.exitCode).toBe(0);
    expect(rBroken.stdout).toContain('incomplete or duplicate gstack team-init markers');
    expect(fs.readFileSync(claudePath, 'utf-8')).toBe(broken);

    // 3. Unmarked legacy or hand-written ## gstack section
    const legacy = '# P\n\n## gstack (REQUIRED — global install)\n\nHand-maintained notes.\n';
    fs.writeFileSync(claudePath, legacy);
    const rLegacy = run(`${TEAM_INIT} required`, { cwd: tmpDir });
    expect(rLegacy.exitCode).toBe(0);
    expect(rLegacy.stdout).toContain('already has an unmarked gstack section');
    expect(fs.readFileSync(claudePath, 'utf-8')).toBe(legacy);
  });

  test('appends managed team-init block cleanly when CLAUDE.md already has a harness-routing block (#5071)', () => {
    const claudePath = path.join(tmpDir, 'CLAUDE.md');
    fs.writeFileSync(
      claudePath,
      '# P\n\n<!-- gstack:begin harness-routing -->\n## gstack skills\nRouter text.\n<!-- gstack:end harness-routing -->\n',
    );
    const r = run(`${TEAM_INIT} optional`, { cwd: tmpDir });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('added gstack optional section');
    const claude = fs.readFileSync(claudePath, 'utf-8');
    expect(claude).toContain('<!-- gstack:begin harness-routing -->');
    expect(claude).toContain('<!-- gstack:begin team-init hash:');
    expect(claude).toContain('## gstack (recommended)');
  });

  test('optional mode checks settings.hooks event arrays only, allowing non-hook check-gstack references while blocking custom hook events (#5071)', () => {
    run(`${TEAM_INIT} required`, { cwd: tmpDir });
    const settingsPath = path.join(tmpDir, '.claude', 'settings.json');
    const hookCjs = path.join(tmpDir, '.claude', 'hooks', 'check-gstack.cjs');
    const claudePath = path.join(tmpDir, 'CLAUDE.md');

    // 1. permissions.allow mentioning check-gstack.cjs must not block a valid downgrade and must be preserved.
    const withPerms = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    withPerms.permissions = { allow: ['Bash(node .claude/hooks/check-gstack.cjs)'] };
    fs.writeFileSync(settingsPath, JSON.stringify(withPerms, null, 2) + '\n');
    const ok = run(`${TEAM_INIT} optional`, { cwd: tmpDir });
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toContain('removed check-gstack PreToolUse hook');
    expect(ok.stdout).toContain('updated gstack optional section');
    const afterOk = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    expect(afterOk.hooks).toBeUndefined();
    expect(afterOk.permissions).toEqual({ allow: ['Bash(node .claude/hooks/check-gstack.cjs)'] });
    expect(fs.existsSync(hookCjs)).toBe(false);
    expect(fs.readFileSync(claudePath, 'utf-8')).toContain('## gstack (recommended)');

    // 2. Non-hook check-gstack reference with unmarked CLAUDE.md and no check-gstack hook must not false-error.
    const unmarked = '# Team Repo\n\n## gstack (custom)\n\nHand-written section.\n';
    fs.writeFileSync(claudePath, unmarked);
    const noopRes = run(`${TEAM_INIT} optional`, { cwd: tmpDir });
    expect(noopRes.exitCode).toBe(0);
    expect(noopRes.stdout).toContain('already has an unmarked gstack section');
    expect(fs.readFileSync(claudePath, 'utf-8')).toBe(unmarked);

    // 3. A custom check-gstack registration in another settings.hooks event array (e.g. PostToolUse) must still refuse cleanly.
    fs.unlinkSync(claudePath);
    run(`${TEAM_INIT} required`, { cwd: tmpDir });
    const claudeBefore = fs.readFileSync(claudePath, 'utf-8');
    const withOtherEvent = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    withOtherEvent.hooks.PostToolUse = [{
      matcher: 'Skill',
      hooks: [{ type: 'command', command: 'node .claude/hooks/check-gstack.cjs' }],
    }];
    fs.writeFileSync(settingsPath, JSON.stringify(withOtherEvent, null, 2) + '\n');
    const refused = run(`${TEAM_INIT} optional`, { cwd: tmpDir });
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain('custom check-gstack hook registration');
    expect(fs.readFileSync(claudePath, 'utf-8')).toBe(claudeBefore);
    expect(fs.existsSync(hookCjs)).toBe(true);
    expect(fs.readdirSync(tmpDir).filter((f) => f.startsWith('CLAUDE.md.'))).toHaveLength(0);
  });

  test('optional mode refuses to unlink check-gstack.cjs when symlinked .claude/hooks resolves outside repo root (#5071)', () => {
    run(`${TEAM_INIT} required`, { cwd: tmpDir });
    const hooksDir = path.join(tmpDir, '.claude', 'hooks');
    const generatedHook = fs.readFileSync(path.join(hooksDir, 'check-gstack.cjs'), 'utf-8');
    // Sibling path sharing tmpDir string prefix also verifies the + path.sep boundary check.
    const sharedHooksDir = tmpDir + '-shared-hooks';
    fs.mkdirSync(sharedHooksDir, { recursive: true });
    try {
      const sharedHookFile = path.join(sharedHooksDir, 'check-gstack.cjs');
      fs.writeFileSync(sharedHookFile, generatedHook);
      fs.rmSync(hooksDir, { recursive: true, force: true });
      fs.symlinkSync(sharedHooksDir, hooksDir);

      const res = run(`${TEAM_INIT} optional`, { cwd: tmpDir });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain('resolves outside the repository');
      expect(fs.existsSync(sharedHookFile)).toBe(true);
      expect(fs.readFileSync(sharedHookFile, 'utf-8')).toBe(generatedHook);
      expect(fs.readFileSync(path.join(tmpDir, '.claude', 'settings.json'), 'utf-8')).not.toContain('check-gstack');
      expect(fs.readFileSync(path.join(tmpDir, 'CLAUDE.md'), 'utf-8')).toContain('## gstack (recommended)');
    } finally {
      fs.rmSync(sharedHooksDir, { recursive: true, force: true });
    }
  });

  test('requires staged temp file before replacing CLAUDE.md and aborts downgrade before hook removal if mktemp fails (#5071)', () => {
    run(`${TEAM_INIT} required`, { cwd: tmpDir });
    const claudePath = path.join(tmpDir, 'CLAUDE.md');
    const settingsPath = path.join(tmpDir, '.claude', 'settings.json');
    const hookCjs = path.join(tmpDir, '.claude', 'hooks', 'check-gstack.cjs');
    const claudeBefore = fs.readFileSync(claudePath, 'utf-8');
    const settingsBefore = fs.readFileSync(settingsPath, 'utf-8');

    const failBin = mkTmpDir();
    try {
      const fakeMktemp = path.join(failBin, 'mktemp');
      fs.writeFileSync(fakeMktemp, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      const env = { PATH: `${failBin}:${process.env.PATH || ''}` };

      // 1. Downgrade must fail before modifying settings.json, deleting check-gstack.cjs, or truncating CLAUDE.md.
      const downgrade = run(`${TEAM_INIT} optional`, { cwd: tmpDir, env });
      expect(downgrade.exitCode).not.toBe(0);
      expect(downgrade.stderr).toContain('temporary file');
      expect(fs.readFileSync(claudePath, 'utf-8')).toBe(claudeBefore);
      expect(fs.readFileSync(settingsPath, 'utf-8')).toBe(settingsBefore);
      expect(fs.existsSync(hookCjs)).toBe(true);
      expect(fs.readdirSync(tmpDir).filter((f) => f.startsWith('CLAUDE.md.'))).toHaveLength(0);

      // 2. Direct in-place refresh in required mode must also fail cleanly without truncating CLAUDE.md.
      const oldBody = '## gstack (REQUIRED — global install)\n\nStale managed snippet.';
      const oldHash = execSync('git hash-object --stdin', {
        cwd: tmpDir,
        input: oldBody + '\n',
        encoding: 'utf-8',
        timeout: 30_000,
      }).trim();
      const staleClaude = `# Team Repo\n\n<!-- gstack:begin team-init hash:${oldHash} -->\n${oldBody}\n<!-- gstack:end team-init -->\n`;
      fs.writeFileSync(claudePath, staleClaude);
      const refresh = run(`${TEAM_INIT} required`, { cwd: tmpDir, env });
      expect(refresh.exitCode).not.toBe(0);
      expect(refresh.stderr).toContain('temporary file');
      expect(fs.readFileSync(claudePath, 'utf-8')).toBe(staleClaude);

      // 3. Propagates write failure (ENOSPC via /dev/full) from the staging loop instead of replacing CLAUDE.md with a truncated file.
      if (fs.existsSync('/dev/full')) {
        fs.writeFileSync(fakeMktemp, '#!/bin/sh\nprintf "%s\\n" /dev/full\n', { mode: 0o755 });
        const enospc = run(`${TEAM_INIT} optional`, { cwd: tmpDir, env });
        expect(enospc.exitCode).not.toBe(0);
        expect(enospc.stderr).toContain('could not write updated CLAUDE.md temporary file');
        expect(fs.readFileSync(claudePath, 'utf-8')).toBe(staleClaude);
        expect(fs.readFileSync(settingsPath, 'utf-8')).toBe(settingsBefore);
        expect(fs.existsSync(hookCjs)).toBe(true);
      }
    } finally {
      fs.rmSync(failBin, { recursive: true, force: true });
    }
  });

  test('optional mode refuses symlinked .claude settings outside repo root, tolerates read-only hooks dir, and rolls back on concurrent CLAUDE.md edit (#5071)', () => {
    run(`${TEAM_INIT} required`, { cwd: tmpDir });
    const claudePath = path.join(tmpDir, 'CLAUDE.md');
    const claudeDir = path.join(tmpDir, '.claude');
    const settingsPath = path.join(claudeDir, 'settings.json');
    const hooksDir = path.join(claudeDir, 'hooks');
    const hookCjs = path.join(hooksDir, 'check-gstack.cjs');

    // 1. Symlinked .claude pointing outside repo root must refuse before modifying shared settings.json or deleting hooks.
    const sharedClaude = tmpDir + '-shared-claude';
    fs.cpSync(claudeDir, sharedClaude, { recursive: true });
    try {
      const sharedSettings = path.join(sharedClaude, 'settings.json');
      const sharedHook = path.join(sharedClaude, 'hooks', 'check-gstack.cjs');
      const sharedSettingsBefore = fs.readFileSync(sharedSettings, 'utf-8');
      const claudeBefore = fs.readFileSync(claudePath, 'utf-8');
      fs.rmSync(claudeDir, { recursive: true, force: true });
      fs.symlinkSync(sharedClaude, claudeDir);

      const symRes = run(`${TEAM_INIT} optional`, { cwd: tmpDir });
      expect(symRes.exitCode).not.toBe(0);
      expect(symRes.stderr).toContain('resolves outside the repository');
      expect(fs.readFileSync(sharedSettings, 'utf-8')).toBe(sharedSettingsBefore);
      expect(fs.existsSync(sharedHook)).toBe(true);
      expect(fs.readFileSync(claudePath, 'utf-8')).toBe(claudeBefore);

      // Restore real in-repo .claude directory for the next assertions.
      fs.unlinkSync(claudeDir);
      fs.cpSync(sharedClaude, claudeDir, { recursive: true });
    } finally {
      fs.rmSync(sharedClaude, { recursive: true, force: true });
    }

    // 2. Concurrent edit to CLAUDE.md while settings.json is being updated must abort without losing the edit and restore settings.json.
    const realBun = process.execPath;
    const raceBin = mkTmpDir();
    try {
      const settingsBeforeRace = fs.readFileSync(settingsPath, 'utf-8');
      const markerFile = path.join(raceBin, 'edited');
      fs.writeFileSync(
        path.join(raceBin, 'bun'),
        `#!/bin/sh
"${realBun}" "$@"
rc=$?
if [ "$rc" -eq 0 ] && [ ! -f "${markerFile}" ]; then
  touch "${markerFile}"
  printf '\n# Concurrent team edit\n' >> "${claudePath}"
fi
exit "$rc"
`,
        { mode: 0o755 },
      );
      const raceRes = run(`${TEAM_INIT} optional`, {
        cwd: tmpDir,
        env: { PATH: `${raceBin}:${process.env.PATH || ''}` },
      });
      expect(raceRes.exitCode).not.toBe(0);
      expect(raceRes.stderr).toContain('changed while gstack-team-init was running');
      expect(fs.readFileSync(claudePath, 'utf-8')).toContain('# Concurrent team edit');
      expect(fs.readFileSync(settingsPath, 'utf-8')).toBe(settingsBeforeRace);
      expect(fs.existsSync(hookCjs)).toBe(true);
      expect(fs.readdirSync(tmpDir).filter((f) => f.startsWith('CLAUDE.md.'))).toHaveLength(0);
      expect(fs.readdirSync(claudeDir).filter((f) => f.startsWith('.settings.'))).toHaveLength(0);
    } finally {
      fs.rmSync(raceBin, { recursive: true, force: true });
    }

    // 3. Read-only .claude/hooks directory must commit both settings.json and CLAUDE.md, warning instead of aborting into split state.
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      fs.unlinkSync(claudePath);
      run(`${TEAM_INIT} required`, { cwd: tmpDir });
      fs.chmodSync(hooksDir, 0o555);
      try {
        const roRes = run(`${TEAM_INIT} optional`, { cwd: tmpDir });
        expect(roRes.exitCode).toBe(0);
        expect(roRes.stdout).toContain('could not be removed');
        expect(fs.readFileSync(settingsPath, 'utf-8')).not.toContain('check-gstack');
        expect(fs.readFileSync(claudePath, 'utf-8')).toContain('## gstack (recommended)');
        expect(fs.existsSync(hookCjs)).toBe(true);
      } finally {
        fs.chmodSync(hooksDir, 0o755);
      }
    }

    // 4. Required mode must not overwrite an unparseable .claude/settings.json.
    const corruptJson = '{\n  // user comment\n  "hooks": {},\n}\n';
    fs.writeFileSync(settingsPath, corruptJson);
    const reqCorrupt = run(`${TEAM_INIT} required`, { cwd: tmpDir });
    expect(reqCorrupt.exitCode).toBe(0);
    expect(reqCorrupt.stdout).toContain('could not update .claude/settings.json');
    expect(fs.readFileSync(settingsPath, 'utf-8')).toBe(corruptJson);
  });

  test('removes vendored copy when present', () => {
    // Create a fake vendored gstack with VERSION file
    const vendoredDir = path.join(tmpDir, '.claude', 'skills', 'gstack');
    fs.mkdirSync(vendoredDir, { recursive: true });
    fs.writeFileSync(path.join(vendoredDir, 'VERSION'), '0.14.0.0');
    fs.writeFileSync(path.join(vendoredDir, 'README.md'), 'vendored');
    // Track it in git
    execSync('git add .claude/skills/gstack/', { cwd: tmpDir, timeout: 30_000 });
    execSync('git commit -m "add vendored gstack"', { cwd: tmpDir, timeout: 30_000 });

    const result = run(`${TEAM_INIT} optional`, { cwd: tmpDir });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Found vendored gstack copy');
    expect(result.stdout).toContain('Removed vendored copy');
    // Vendored dir should be gone
    expect(fs.existsSync(vendoredDir)).toBe(false);
    // .gitignore should have the entry
    const gitignore = fs.readFileSync(path.join(tmpDir, '.gitignore'), 'utf-8');
    expect(gitignore).toContain('.claude/skills/gstack/');
  });

  test('skips when no vendored copy present', () => {
    const result = run(`${TEAM_INIT} optional`, { cwd: tmpDir });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain('Found vendored gstack copy');
  });

  test('skips when .claude/skills/gstack is a symlink', () => {
    // Create a symlink (not a real vendored copy)
    const skillsDir = path.join(tmpDir, '.claude', 'skills');
    fs.mkdirSync(skillsDir, { recursive: true });
    const targetDir = mkTmpDir();
    fs.writeFileSync(path.join(targetDir, 'VERSION'), '0.14.0.0');
    fs.symlinkSync(targetDir, path.join(skillsDir, 'gstack'));

    const result = run(`${TEAM_INIT} optional`, { cwd: tmpDir });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain('Found vendored gstack copy');
    // Symlink should still exist
    expect(fs.lstatSync(path.join(skillsDir, 'gstack')).isSymbolicLink()).toBe(true);
    fs.rmSync(targetDir, { recursive: true, force: true });
  });

  test('does not duplicate .gitignore entry on re-run', () => {
    // Create vendored copy
    const vendoredDir = path.join(tmpDir, '.claude', 'skills', 'gstack');
    fs.mkdirSync(vendoredDir, { recursive: true });
    fs.writeFileSync(path.join(vendoredDir, 'VERSION'), '0.14.0.0');
    execSync('git add .claude/skills/gstack/', { cwd: tmpDir, timeout: 30_000 });
    execSync('git commit -m "add vendored"', { cwd: tmpDir, timeout: 30_000 });

    run(`${TEAM_INIT} optional`, { cwd: tmpDir });

    // Re-create vendored dir to simulate re-run scenario
    fs.mkdirSync(vendoredDir, { recursive: true });
    fs.writeFileSync(path.join(vendoredDir, 'VERSION'), '0.14.0.0');
    run(`${TEAM_INIT} optional`, { cwd: tmpDir });

    const gitignore = fs.readFileSync(path.join(tmpDir, '.gitignore'), 'utf-8');
    const matches = gitignore.match(/\.claude\/skills\/gstack\//g);
    expect(matches).toHaveLength(1);
  });
});

describe('setup --team / --no-team / -q', () => {
  // Run the real installer from a private payload: setup can rebuild binaries,
  // regenerate source, and install skills. None may target this test's checkout.
  function withSetup(check: (fixture: { setup: string; cwd: string; env: NodeJS.ProcessEnv; home: string }) => void): void {
    const protectedPaths = ['setup', 'SKILL.md', 'gstack/llms.txt', 'design/dist/design'];
    const snapshot = () => protectedPaths.map(rel => {
      const file = path.join(ROOT, rel);
      try {
        const stat = fs.statSync(file, { bigint: true });
        return { rel, mtimeNs: stat.mtimeNs, sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { rel, missing: true };
        throw error;
      }
    });
    const before = snapshot();
    const tmp = mkTmpDir();
    const cwd = path.join(tmp, 'gstack');
    const home = path.join(tmp, 'home');
    const commands = path.join(tmp, 'commands');
    const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
    const write = (rel: string, content: string) => {
      const file = path.join(cwd, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content, { mode: 0o755 });
    };
    try {
      for (const rel of [
        'setup', 'VERSION', 'SKILL.md', 'review/SKILL.md', 'bin/gstack-config', 'bin/gstack-lock.sh', 'bin/gstack-patch-names',
        'bin/gstack-state-root.sh', 'bin/gstack-bun-version.sh', 'bin/gstack-path-spelling.sh', 'bin/gstack-skill-name.sh', 'bin/gstack-claude-root.sh', 'bin/gstack-install-registry.sh', 'bin/gstack-render-claude.sh', 'bin/gstack-host-renders.sh',
        'scripts/resolve-codex-generation-model.ts', 'scripts/models.ts', 'scripts/preflight-codex-overlap.ts',
        'scripts/discover-skills.ts', 'scripts/external-skill-names.ts', 'scripts/host-config.ts',
        'lib/claude-code-migration.ts', 'lib/model-policy.ts', 'lib/model-catalog.ts', 'lib/model-families.ts',
        'lib/model-policy-notice.ts', 'lib/state-root.ts', 'lib/bun-isolation.ts',
      ]) {
        const dest = path.join(cwd, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(path.join(ROOT, rel), dest);
      }
      fs.mkdirSync(path.join(cwd, 'hosts'));
      for (const name of fs.readdirSync(path.join(ROOT, 'hosts')).filter(name => name.endsWith('.ts'))) {
        fs.copyFileSync(path.join(ROOT, 'hosts', name), path.join(cwd, 'hosts', name));
      }
      for (const dir of ['browse/src', 'make-pdf/src', 'design/src', 'lib']) fs.mkdirSync(path.join(cwd, dir), { recursive: true });
      // Same executable-presence contract as setup-needs-build.test.ts. These
      // tests cover installer messages, not compiler output or dependency install.
      for (const binary of ['browse/dist/browse', 'design/dist/design', 'make-pdf/dist/pdf']) {
        write(binary, '#!/bin/sh\nexit 0\n');
        if (process.platform === 'win32') write(`${binary}.exe`, '#!/bin/sh\nexit 0\n');
      }
      write('browse/dist/.build-complete', 'complete\n');
      fs.mkdirSync(commands);
      fs.mkdirSync(home);
      // Only installation/generation prerequisites are stubbed. The model
      // resolver, flag parser, logging, skill registration and completion run
      // unchanged. Unexpected commands (including a build) fail the test.
      fs.writeFileSync(path.join(commands, 'bun'), `#!/usr/bin/env bash
[ "$1 $2 $3" = '--no-env-file --config=/dev/null --tsconfig-override=/dev/null' ] && shift 3
case "$*" in
  'install --production --frozen-lockfile') exit 0 ;;
  *'/bin/gstack-migrate-claude-code --install-dir '*)
    [[ "$#" -eq 5 && "$2" = --install-dir && "$4" = --skills-dir ]] || exit 90
    exit 0 ;;
  'run gen:skill-docs --host codex --model gpt-6-astra') mkdir -p .agents/skills; exit 0 ;;
  'run scripts/resolve-codex-generation-model.ts') exec ${quote(process.execPath)} "$@" ;;
  *'/scripts/preflight-codex-overlap.ts --source '*)
    [[ "$#" -eq 13 && "$1" = ${quote(path.join(cwd, 'scripts/preflight-codex-overlap.ts'))}
      && "$2" = --source && "$3" = ${quote(cwd)}
      && "$4" = --namespace && "$5" = ${quote(path.join(home, '.codex/skills'))}
      && "$6" = --selected && "$7" = 0 && "$8" = --local && "$9" = 0
      && "\${10}" = --windows && "\${11}" = ${process.platform === 'win32' ? '1' : '0'}
      && "\${12}" = --relocation && "\${13}" = ${quote(path.join(home, '.gstack/repos/gstack'))} ]] || exit 90
    exec ${quote(process.execPath)} "$@" ;;
  *) echo "Unexpected setup prerequisite: $*" >&2; exit 90 ;;
esac
`, { mode: 0o755 });
      // setup's legacy cache cleanup uses this absolute path even with a
      // private HOME/TMPDIR. Leave the shared cache untouched in this fixture.
      const realRm = Bun.which('rm');
      if (!realRm) throw new Error('rm is required for the setup fixture');
      fs.writeFileSync(path.join(commands, 'rm'), `#!/usr/bin/env bash
if [ "$#" -eq 2 ] && [ "$1" = -f ] && [ "$2" = /tmp/gstack-latest-version ]; then exit 0; fi
exec ${quote(realRm)} "$@"
`, { mode: 0o755 });
      const state = path.join(home, '.gstack');
      const env: NodeJS.ProcessEnv = {
        PATH: `${commands}${path.delimiter}${process.env.PATH ?? ''}`,
        HOME: home, USERPROFILE: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
        CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
        GSTACK_HOME: state, GSTACK_STATE_ROOT: state,
        GSTACK_SKIP_PLAYWRIGHT: '1', GSTACK_SKIP_FONTS: '1', GSTACK_SKIP_COREUTILS: '1', GSTACK_SKIP_ASIDE: '1',
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      };
      check({ setup: quote(path.join(cwd, 'setup')), cwd, env, home });
      expect(fs.readFileSync(path.join(state, '.last-setup-version'), 'utf8').trim()).toBe(fs.readFileSync(path.join(cwd, 'VERSION'), 'utf8').trim());
    } finally {
      try { expect(snapshot()).toEqual(before); }
      finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    }
  }

  test(
    'setup -q produces no stdout',
    () => withSetup(fixture => {
      const result = runBashScript(`bash ${fixture.setup} -q`, { cwd: fixture.cwd, env: fixture.env, timeout: 10000 });
      expect(result.status, result.stderr).toBe(0);
      // -q should suppress informational output (may still have some output from build)
      // The key test is that the "Skill naming:" prompt and "gstack ready" messages are suppressed
      expect(result.stdout).not.toContain('Skill naming:');
      expect(result.stdout).not.toContain('gstack ready');
      expect(fs.realpathSync(path.join(fixture.home, '.claude/skills/gstack'))).toBe(fs.realpathSync(fixture.cwd));
    }),
    180_000,
  );

  test(
    'setup --local prints deprecation warning',
    () => withSetup(fixture => {
      // stderr capture: run via bash redirect so we can capture stderr
      const result = runBashScript(`bash ${fixture.setup} --local -q 2>&1`, { cwd: fixture.cwd, env: fixture.env, timeout: 10000 });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain('deprecated');
      expect(fs.realpathSync(path.join(fixture.cwd, '.claude/skills/review/SKILL.md'))).toBe(path.join(fs.realpathSync(fixture.cwd), 'review/SKILL.md'));
    }),
    180_000,
  );
});
