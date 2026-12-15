import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as os from 'os';
import { canRevokeReads, canRevokeWrites } from './helpers/fs-caps';

const ROOT = path.resolve(import.meta.dir, '..');
const UNINSTALL = path.join(ROOT, 'bin', 'gstack-uninstall');

describe('gstack-uninstall', () => {
  test('syntax check passes', () => {
    const result = spawnSync('bash', ['-n', UNINSTALL], { stdio: 'pipe', timeout: 30_000 });
    expect(result.status).toBe(0);
  });

  test('--help prints usage and exits 0', () => {
    const result = spawnSync('bash', [UNINSTALL, '--help'], { stdio: 'pipe', timeout: 30_000 });
    expect(result.status).toBe(0);
    const output = result.stdout.toString();
    expect(output).toContain('gstack-uninstall');
    expect(output).toContain('--force');
    expect(output).toContain('--keep-state');
  });

  test('unknown flag exits with error', () => {
    const result = spawnSync('bash', [UNINSTALL, '--bogus'], {
      stdio: 'pipe',
      timeout: 30_000,
      env: { ...process.env, HOME: '/nonexistent', CODEX_HOME: '' },
    });
    expect(result.status).toBe(1);
    expect(result.stderr.toString()).toContain('Unknown option');
  });

  describe('integration tests with mock layout', () => {
    let tmpDir: string;
    let mockHome: string;
    let mockGitRoot: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-uninstall-test-'));
      mockHome = path.join(tmpDir, 'home');
      mockGitRoot = path.join(tmpDir, 'repo');

      // Create mock gstack install layout
      fs.mkdirSync(path.join(mockHome, '.claude', 'skills', 'gstack'), { recursive: true });
      fs.writeFileSync(path.join(mockHome, '.claude', 'skills', 'gstack', 'SKILL.md'), 'test');

      // Create per-skill symlinks (both old unprefixed and new prefixed)
      fs.symlinkSync('gstack/review', path.join(mockHome, '.claude', 'skills', 'review'));
      fs.symlinkSync('gstack/ship', path.join(mockHome, '.claude', 'skills', 'gstack-ship'));

      // Create a non-gstack symlink (should NOT be removed)
      fs.mkdirSync(path.join(mockHome, '.claude', 'skills', 'other-tool'), { recursive: true });

      // Create state directory
      fs.mkdirSync(path.join(mockHome, '.gstack', 'projects'), { recursive: true });
      fs.writeFileSync(path.join(mockHome, '.gstack', 'config.json'), '{}');

      // Create mock git repo
      fs.mkdirSync(mockGitRoot, { recursive: true });
      spawnSync('git', ['init', '-b', 'main'], { cwd: mockGitRoot, stdio: 'pipe', timeout: 30_000 });
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('--force removes global Claude skills and state', () => {
      const result = spawnSync('bash', [UNINSTALL, '--force'], {
        stdio: 'pipe',
        timeout: 30_000,
        env: {
          ...process.env,
          HOME: mockHome,
          CODEX_HOME: '',
          GSTACK_DIR: path.join(mockHome, '.claude', 'skills', 'gstack'),
          GSTACK_STATE_DIR: path.join(mockHome, '.gstack'),
        },
        cwd: mockGitRoot,
      });

      expect(result.status).toBe(0);
      const output = result.stdout.toString();
      expect(output).toContain('gstack uninstalled');

      // Global skill dir should be removed
      expect(fs.existsSync(path.join(mockHome, '.claude', 'skills', 'gstack'))).toBe(false);

      // Per-skill symlinks pointing into gstack/ should be removed
      expect(fs.existsSync(path.join(mockHome, '.claude', 'skills', 'review'))).toBe(false);
      expect(fs.existsSync(path.join(mockHome, '.claude', 'skills', 'gstack-ship'))).toBe(false);

      // Non-gstack tool should still exist
      expect(fs.existsSync(path.join(mockHome, '.claude', 'skills', 'other-tool'))).toBe(true);

      // State should be removed
      expect(fs.existsSync(path.join(mockHome, '.gstack'))).toBe(false);
    });

    test('--keep-state preserves state directory', () => {
      const result = spawnSync('bash', [UNINSTALL, '--force', '--keep-state'], {
        stdio: 'pipe',
        timeout: 30_000,
        env: {
          ...process.env,
          HOME: mockHome,
          CODEX_HOME: '',
          GSTACK_DIR: path.join(mockHome, '.claude', 'skills', 'gstack'),
          GSTACK_STATE_DIR: path.join(mockHome, '.gstack'),
        },
        cwd: mockGitRoot,
      });

      expect(result.status).toBe(0);

      // Skills should be removed
      expect(fs.existsSync(path.join(mockHome, '.claude', 'skills', 'gstack'))).toBe(false);

      // State should still exist
      expect(fs.existsSync(path.join(mockHome, '.gstack'))).toBe(true);
      expect(fs.existsSync(path.join(mockHome, '.gstack', 'config.json'))).toBe(true);
    });

    test('clean system outputs nothing to remove', () => {
      const cleanHome = path.join(tmpDir, 'clean-home');
      fs.mkdirSync(cleanHome, { recursive: true });

      const result = spawnSync('bash', [UNINSTALL, '--force'], {
        stdio: 'pipe',
        env: {
          ...process.env,
          HOME: cleanHome,
          CODEX_HOME: '',
          GSTACK_DIR: path.join(cleanHome, 'nonexistent'),
          GSTACK_STATE_DIR: path.join(cleanHome, '.gstack'),
        },
        timeout: 30_000,
        cwd: mockGitRoot,
      });

      expect(result.status).toBe(0);
      expect(result.stdout.toString()).toContain('Nothing to remove');
    });

    test('upgrade path: prefixed install + uninstall cleans both old and new symlinks', () => {
      // Simulate the state after setup --no-prefix followed by setup (with prefix):
      // Both old unprefixed and new prefixed symlinks exist
      // (mockHome already has both 'review' and 'gstack-ship' symlinks)

      const result = spawnSync('bash', [UNINSTALL, '--force'], {
        stdio: 'pipe',
        timeout: 30_000,
        env: {
          ...process.env,
          HOME: mockHome,
          CODEX_HOME: '',
          GSTACK_DIR: path.join(mockHome, '.claude', 'skills', 'gstack'),
          GSTACK_STATE_DIR: path.join(mockHome, '.gstack'),
        },
        cwd: mockGitRoot,
      });

      expect(result.status).toBe(0);

      // Both old (review) and new (gstack-ship) symlinks should be gone
      expect(fs.existsSync(path.join(mockHome, '.claude', 'skills', 'review'))).toBe(false);
      expect(fs.existsSync(path.join(mockHome, '.claude', 'skills', 'gstack-ship'))).toBe(false);

      // Non-gstack should survive
      expect(fs.existsSync(path.join(mockHome, '.claude', 'skills', 'other-tool'))).toBe(true);
    });

    test('--force removes Cursor gstack skills and leaves other Cursor skills', () => {
      // Cursor installs are rendered real dirs, so removal is gated on the
      // generated banner in SKILL.md (S5) — the managed fixtures carry it.
      const banner = '<!-- AUTO-GENERATED from SKILL.md.tmpl - DO NOT EDIT DIRECTLY -->\n# x\n';
      fs.mkdirSync(path.join(mockHome, '.cursor', 'skills', 'gstack'), { recursive: true });
      fs.writeFileSync(path.join(mockHome, '.cursor', 'skills', 'gstack', 'SKILL.md'), banner);
      fs.mkdirSync(path.join(mockHome, '.cursor', 'skills', 'gstack-review'), { recursive: true });
      fs.writeFileSync(path.join(mockHome, '.cursor', 'skills', 'gstack-review', 'SKILL.md'), banner);
      fs.mkdirSync(path.join(mockHome, '.cursor', 'skills', 'frontend-design'), { recursive: true });
      fs.writeFileSync(path.join(mockHome, '.cursor', 'skills', 'frontend-design', 'SKILL.md'), 'keep');

      fs.mkdirSync(path.join(mockGitRoot, '.cursor', 'skills', 'gstack-ship'), { recursive: true });
      fs.writeFileSync(path.join(mockGitRoot, '.cursor', 'skills', 'gstack-ship', 'SKILL.md'), banner);
      fs.mkdirSync(path.join(mockGitRoot, '.cursor', 'rules'), { recursive: true });
      fs.writeFileSync(path.join(mockGitRoot, '.cursor', 'rules', 'keep.md'), 'keep');

      const result = spawnSync('bash', [UNINSTALL, '--force'], {
        stdio: 'pipe',
        timeout: 30_000,
        env: {
          ...process.env,
          HOME: mockHome,
          CODEX_HOME: '',
          GSTACK_DIR: path.join(mockHome, '.claude', 'skills', 'gstack'),
          GSTACK_STATE_DIR: path.join(mockHome, '.gstack'),
        },
        cwd: mockGitRoot,
      });

      expect(result.status).toBe(0);

      expect(fs.existsSync(path.join(mockHome, '.cursor', 'skills', 'gstack'))).toBe(false);
      expect(fs.existsSync(path.join(mockHome, '.cursor', 'skills', 'gstack-review'))).toBe(false);
      expect(fs.existsSync(path.join(mockHome, '.cursor', 'skills', 'frontend-design'))).toBe(true);
      expect(fs.existsSync(path.join(mockGitRoot, '.cursor', 'skills', 'gstack-ship'))).toBe(false);
      expect(fs.existsSync(path.join(mockGitRoot, '.cursor', 'rules', 'keep.md'))).toBe(true);
    });

    // Value: protects=uninstall clears gstack's Gemini CLI skills from ~/.gemini/skills, a folder the user's own skills share;
    //   fails_when=the Gemini block is dropped, or loses the provenance gate and sweeps a user's gstack-prefixed skill;
    //   why_new=#1247 adds the Gemini CLI host; seam=none; no_claim=Gemini CLI itself (temp HOME fixture)
    test('--force removes Gemini CLI gstack skills and leaves the user\'s own', () => {
      const banner = '<!-- AUTO-GENERATED from SKILL.md.tmpl - DO NOT EDIT DIRECTLY -->\n# x\n';
      const skills = path.join(mockHome, '.gemini', 'skills');
      const render = path.join(tmpDir, 'render', 'gstack-review');
      fs.mkdirSync(render, { recursive: true });
      fs.writeFileSync(path.join(render, 'SKILL.md'), banner);
      fs.mkdirSync(path.join(skills, 'gstack'), { recursive: true });
      fs.writeFileSync(path.join(skills, 'gstack', 'SKILL.md'), banner);
      fs.symlinkSync(render, path.join(skills, 'gstack-review'));
      for (const [name, body] of [['gstack-my-notes', '# mine\n'], ['frontend-design', 'keep']]) {
        fs.mkdirSync(path.join(skills, name), { recursive: true });
        fs.writeFileSync(path.join(skills, name, 'SKILL.md'), body);
      }
      fs.writeFileSync(path.join(mockHome, '.gemini', 'settings.json'), '{}');

      const result = spawnSync('bash', [UNINSTALL, '--force'], {
        stdio: 'pipe',
        timeout: 30_000,
        env: {
          ...process.env,
          HOME: mockHome,
          CODEX_HOME: '',
          GSTACK_DIR: path.join(mockHome, '.claude', 'skills', 'gstack'),
          GSTACK_STATE_DIR: path.join(mockHome, '.gstack'),
        },
        cwd: mockGitRoot,
      });

      expect(result.status).toBe(0);
      expect(fs.existsSync(path.join(skills, 'gstack'))).toBe(false);
      expect(fs.existsSync(path.join(skills, 'gstack-review'))).toBe(false);
      expect(fs.existsSync(path.join(render, 'SKILL.md'))).toBe(true);
      expect(fs.existsSync(path.join(skills, 'gstack-my-notes', 'SKILL.md'))).toBe(true);
      expect(fs.existsSync(path.join(skills, 'frontend-design', 'SKILL.md'))).toBe(true);
      expect(fs.existsSync(path.join(mockHome, '.gemini', 'settings.json'))).toBe(true);
      expect(result.stderr.toString()).toContain('gstack-my-notes');
    });

    test("a user's own gstack-prefixed Cursor dir (no banner) survives and is listed", () => {
      // S5: the bare gstack* glob must not sweep a dir that merely starts
      // with "gstack" — provenance comes from the generated banner, and a
      // hand-written SKILL.md never carries it.
      const foreign = path.join(mockHome, '.cursor', 'skills', 'gstack-fork-notes');
      fs.mkdirSync(foreign, { recursive: true });
      fs.writeFileSync(path.join(foreign, 'SKILL.md'), '# my own notes\n');

      const foreignLocal = path.join(mockGitRoot, '.cursor', 'skills', 'gstack-my-rules');
      fs.mkdirSync(foreignLocal, { recursive: true });
      fs.writeFileSync(path.join(foreignLocal, 'SKILL.md'), '# hand-written\n');

      const result = spawnSync('bash', [UNINSTALL, '--force'], {
        stdio: 'pipe',
        timeout: 30_000,
        env: {
          ...process.env,
          HOME: mockHome,
          CODEX_HOME: '',
          GSTACK_DIR: path.join(mockHome, '.claude', 'skills', 'gstack'),
          GSTACK_STATE_DIR: path.join(mockHome, '.gstack'),
        },
        cwd: mockGitRoot,
      });

      expect(result.status).toBe(0);
      expect(fs.existsSync(foreign)).toBe(true);
      expect(fs.existsSync(foreignLocal)).toBe(true);
      const stderr = result.stderr.toString();
      expect(stderr).toContain('left in place');
      expect(stderr).toContain('gstack-fork-notes');
      expect(stderr).toContain('gstack-my-rules');
    });
  });
});

// ----------------------------------------------------------------------
// Hook-cleanup ordering (phantom-hooks fix). Pre-v1.67.2, the settings
// cleanup ran AFTER `rm -rf $CLAUDE_SKILLS/gstack` — and SETTINGS_HOOK
// resolves via $(dirname "$0") INSIDE that root, so a real global uninstall
// (running the installed copy) silently orphaned every hook. Prior tests
// masked this by running the uninstaller from the repo checkout. This test
// runs the INSTALLED copy.
// ----------------------------------------------------------------------

describe('hook cleanup runs before the install root is deleted', () => {
  test('uninstall executed FROM the install root still removes hook entries', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-uninstall-order-'));
    try {
      const mockHome = path.join(tmp, 'home');
      const installRoot = path.join(mockHome, '.claude', 'skills', 'gstack');
      const installBin = path.join(installRoot, 'bin');
      fs.mkdirSync(installBin, { recursive: true });
      // The installed copies — the uninstaller under test IS the one inside
      // the root it deletes.
      for (const b of ['gstack-uninstall', 'gstack-settings-hook', 'gstack-session-update', 'gstack-config', 'gstack-state-root.sh', 'gstack-lock.sh']) {
        const src = path.join(ROOT, 'bin', b);
        const dst = path.join(installBin, b);
        fs.copyFileSync(src, dst);
        fs.chmodSync(dst, 0o755);
      }
      const settingsFile = path.join(mockHome, '.claude', 'settings.json');
      fs.writeFileSync(settingsFile, JSON.stringify({
        hooks: {
          PostToolUse: [{
            matcher: '(AskUserQuestion|mcp__.*__AskUserQuestion)',
            _gstack_source: 'auq-error-fallback',
            hooks: [{ type: 'command', command: '/dead/wt/hosts/claude/hooks/auq-error-fallback-hook', timeout: 5 }],
          }],
          Stop: [{
            hooks: [{ type: 'command', command: `${installRoot}/hosts/claude/hooks/timeline-stop-hook`, timeout: 5 }],
          }],
          PreCompact: [{ hooks: [{ type: 'command', command: '/Users/me/my-own-hook' }] }],
        },
      }, null, 2));
      fs.mkdirSync(path.join(mockHome, '.gstack'), { recursive: true });

      const result = spawnSync('bash', [path.join(installBin, 'gstack-uninstall'), '--force', '--keep-state'], {
        stdio: 'pipe',
        timeout: 30_000,
        env: {
          ...process.env,
          HOME: mockHome,
          CODEX_HOME: '',
          GSTACK_SETTINGS_FILE: settingsFile,
          GSTACK_STATE_ROOT: path.join(mockHome, '.gstack'),
        },
        cwd: tmp,
      });
      expect(result.status).toBe(0);

      // Install root gone…
      expect(fs.existsSync(installRoot)).toBe(false);
      // …and the hook entries were still cleaned (cleanup ran BEFORE deletion).
      const s = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
      expect(s.hooks?.PostToolUse).toBeUndefined();
      expect(s.hooks?.Stop).toBeUndefined();
      // The user's own hook survives the sweep.
      expect(s.hooks?.PreCompact?.[0]?.hooks?.[0]?.command).toBe('/Users/me/my-own-hook');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    // 30s: the copied uninstaller spawns several bun -e children; on a loaded
    // box their cold starts blow bun's default 5s per-test timeout.
  }, 30000);
});

describe('the Memorable bridge hook is removed by name and the kept config is left honest', () => {
  test('a tag-stripped memorable entry is removed, reported, and memorable_recall is set off under --keep-state', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-uninstall-memo-'));
    try {
      const mockHome = path.join(tmp, 'home');
      const installRoot = path.join(mockHome, '.claude', 'skills', 'gstack');
      const installBin = path.join(installRoot, 'bin');
      fs.mkdirSync(installBin, { recursive: true });
      for (const b of ['gstack-uninstall', 'gstack-settings-hook', 'gstack-session-update', 'gstack-config', 'gstack-state-root.sh', 'gstack-lock.sh']) {
        const dst = path.join(installBin, b);
        fs.copyFileSync(path.join(ROOT, 'bin', b), dst);
        fs.chmodSync(dst, 0o755);
      }
      const settingsFile = path.join(mockHome, '.claude', 'settings.json');
      fs.writeFileSync(settingsFile, JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: 'command', command: `${installRoot}/hosts/claude/hooks/memorable-user-prompt-hook`, timeout: 5 }] },
            { hooks: [{ type: 'command', command: '"/Users/me/.memorable/bin/memorable" hook user-prompt' }] },
          ],
        },
      }, null, 2));
      const stateRoot = path.join(mockHome, '.gstack');
      fs.mkdirSync(stateRoot, { recursive: true });
      const env = { ...process.env, HOME: mockHome, CODEX_HOME: '', GSTACK_SETTINGS_FILE: settingsFile, GSTACK_STATE_ROOT: stateRoot };
      spawnSync('bash', [path.join(installBin, 'gstack-config'), 'set', 'memorable_recall', 'on'], { env, timeout: 20_000 });

      const result = spawnSync('bash', [path.join(installBin, 'gstack-uninstall'), '--force', '--keep-state'], {
        stdio: 'pipe', timeout: 30_000, env, cwd: tmp, encoding: 'utf-8',
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Memorable UserPromptSubmit hook');
      const s = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
      // gstack's entry gone, the vendor's own entry untouched
      expect(s.hooks.UserPromptSubmit).toHaveLength(1);
      expect(s.hooks.UserPromptSubmit[0].hooks[0].command).toContain('.memorable/bin/memorable');
      expect(fs.readFileSync(path.join(stateRoot, 'config.yaml'), 'utf-8')).toMatch(/memorable_recall: off/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30000);
});

describe('the Memorable arm stays quiet when nothing of its is registered', () => {
  test('no memorable entry -> no "Memorable UserPromptSubmit hook" in the summary, exit 0', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-uninstall-memo-none-'));
    try {
      const mockHome = path.join(tmp, 'home');
      const installRoot = path.join(mockHome, '.claude', 'skills', 'gstack');
      const installBin = path.join(installRoot, 'bin');
      fs.mkdirSync(installBin, { recursive: true });
      for (const b of ['gstack-uninstall', 'gstack-settings-hook', 'gstack-session-update', 'gstack-config', 'gstack-state-root.sh', 'gstack-lock.sh']) {
        const dst = path.join(installBin, b);
        fs.copyFileSync(path.join(ROOT, 'bin', b), dst);
        fs.chmodSync(dst, 0o755);
      }
      const settingsFile = path.join(mockHome, '.claude', 'settings.json');
      fs.writeFileSync(settingsFile, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: '/Users/me/my-own-hook' }] }] } }, null, 2));
      fs.mkdirSync(path.join(mockHome, '.gstack'), { recursive: true });
      const result = spawnSync('bash', [path.join(installBin, 'gstack-uninstall'), '--force', '--keep-state'], {
        stdio: 'pipe', timeout: 30_000, encoding: 'utf-8', cwd: tmp,
        env: { ...process.env, HOME: mockHome, CODEX_HOME: '', GSTACK_SETTINGS_FILE: settingsFile, GSTACK_STATE_ROOT: path.join(mockHome, '.gstack') },
      });
      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain('Memorable UserPromptSubmit hook');
      const s = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
      expect(s.hooks.UserPromptSubmit[0].hooks[0].command).toBe('/Users/me/my-own-hook');
      // the consent flip only runs when the key reads on: no config file is created just to say off
      expect(fs.existsSync(path.join(mockHome, '.gstack', 'config.yaml'))).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30000);
});

describe('hook cleanup under lock contention is loud, never silent (review-army)', () => {
  test('a held foreign lock during uninstall surfaces the give-up warning on stderr', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-uninstall-lock-'));
    try {
      const mockHome = path.join(tmp, 'home');
      const installRoot = path.join(mockHome, '.claude', 'skills', 'gstack');
      const installBin = path.join(installRoot, 'bin');
      fs.mkdirSync(installBin, { recursive: true });
      for (const b of ['gstack-uninstall', 'gstack-settings-hook', 'gstack-session-update', 'gstack-config', 'gstack-state-root.sh', 'gstack-lock.sh']) {
        const dst = path.join(installBin, b);
        fs.copyFileSync(path.join(ROOT, 'bin', b), dst);
        fs.chmodSync(dst, 0o755);
      }
      const settingsFile = path.join(mockHome, '.claude', 'settings.json');
      fs.writeFileSync(settingsFile, JSON.stringify({
        hooks: {
          Stop: [{
            _gstack_source: 'gstack-timeline-stop',
            hooks: [{ type: 'command', command: `${installRoot}/hosts/claude/hooks/timeline-stop-hook` }],
          }],
        },
      }, null, 2));
      fs.mkdirSync(path.join(mockHome, '.gstack'), { recursive: true });
      // A fresh foreign lock: pre-fix, every cleanup call silently skipped and
      // uninstall reported clean while orphaning the hooks forever.
      fs.mkdirSync(`${settingsFile}.lock`);
      fs.writeFileSync(path.join(`${settingsFile}.lock`, 'owner'), 'another-live-process');

      const result = spawnSync('bash', [path.join(installBin, 'gstack-uninstall'), '--force', '--keep-state'], {
        stdio: 'pipe',
        timeout: 30_000,
        env: {
          ...process.env,
          HOME: mockHome,
          CODEX_HOME: '',
          GSTACK_SETTINGS_FILE: settingsFile,
          GSTACK_STATE_ROOT: path.join(mockHome, '.gstack'),
          GSTACK_SETTINGS_LOCK_TIMEOUT_MS: '300',
        },
        cwd: tmp,
      });
      const stderr = result.stderr.toString();
      const s = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
      const cleaned = s.hooks?.Stop === undefined;
      // Either the sweep still happened, or the user SEES why it didn't.
      expect(cleaned || /could not acquire lock/.test(stderr)).toBe(true);
      expect(/could not acquire lock/.test(stderr)).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    // 30s: several settings-hook calls each wait out the 300ms lock give-up,
    // and their bun -e cold starts stack up under load — the default 5s
    // per-test budget is too tight on a busy box.
  }, 30000);
});

describe('the consent key never outlives the hook, even when the config lives outside the removed state dir', () => {
  test('full uninstall (no --keep-state) with GSTACK_STATE_ROOT elsewhere: memorable_recall flips off there', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-uninstall-memo-root-'));
    try {
      const mockHome = path.join(tmp, 'home');
      const otherRoot = path.join(tmp, 'elsewhere');
      const installRoot = path.join(mockHome, '.claude', 'skills', 'gstack');
      const installBin = path.join(installRoot, 'bin');
      fs.mkdirSync(installBin, { recursive: true });
      fs.mkdirSync(otherRoot, { recursive: true });
      for (const b of ['gstack-uninstall', 'gstack-settings-hook', 'gstack-session-update', 'gstack-config', 'gstack-state-root.sh', 'gstack-lock.sh']) {
        const dst = path.join(installBin, b);
        fs.copyFileSync(path.join(ROOT, 'bin', b), dst);
        fs.chmodSync(dst, 0o755);
      }
      const settingsFile = path.join(mockHome, '.claude', 'settings.json');
      fs.writeFileSync(settingsFile, JSON.stringify({ hooks: {} }));
      fs.mkdirSync(path.join(mockHome, '.gstack'), { recursive: true });
      const env = { ...process.env, HOME: mockHome, CODEX_HOME: '', GSTACK_SETTINGS_FILE: settingsFile, GSTACK_STATE_ROOT: otherRoot };
      expect(spawnSync('bash', [path.join(installBin, 'gstack-config'), 'set', 'memorable_recall', 'on'], { env, timeout: 20_000 }).status).toBe(0);
      const result = spawnSync('bash', [path.join(installBin, 'gstack-uninstall'), '--force'], {
        stdio: 'pipe', timeout: 30_000, encoding: 'utf-8', cwd: tmp, env,
      });
      expect(result.status).toBe(0);
      expect(fs.existsSync(path.join(mockHome, '.gstack'))).toBe(false); // the default state dir went
      expect(fs.readFileSync(path.join(otherRoot, 'config.yaml'), 'utf-8')).toMatch(/memorable_recall: off/); // the real config did not keep consent
      expect(result.stdout).toContain('memorable_recall consent (set off)');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('the consent flip does not depend on the hook manager being present', () => {
  test('gstack-settings-hook missing from the install: memorable_recall still goes off', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-uninstall-memo-nohook-'));
    try {
      const mockHome = path.join(tmp, 'home');
      const installRoot = path.join(mockHome, '.claude', 'skills', 'gstack');
      const installBin = path.join(installRoot, 'bin');
      fs.mkdirSync(installBin, { recursive: true });
      for (const b of ['gstack-uninstall', 'gstack-config', 'gstack-state-root.sh', 'gstack-lock.sh']) { // no settings hook, no session-update
        const dst = path.join(installBin, b);
        fs.copyFileSync(path.join(ROOT, 'bin', b), dst);
        fs.chmodSync(dst, 0o755);
      }
      const stateRoot = path.join(mockHome, '.gstack');
      fs.mkdirSync(stateRoot, { recursive: true });
      const env = { ...process.env, HOME: mockHome, CODEX_HOME: '', GSTACK_STATE_ROOT: stateRoot };
      expect(spawnSync('bash', [path.join(installBin, 'gstack-config'), 'set', 'memorable_recall', 'on'], { env, timeout: 20_000 }).status).toBe(0);
      const result = spawnSync('bash', [path.join(installBin, 'gstack-uninstall'), '--force', '--keep-state'], {
        stdio: 'pipe', timeout: 30_000, encoding: 'utf-8', cwd: tmp, env,
      });
      expect(result.status).toBe(0);
      expect(fs.readFileSync(path.join(stateRoot, 'config.yaml'), 'utf-8')).toMatch(/memorable_recall: off/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('state-root safety: only the default root is deleted (docs/state-root.md)', () => {
  let tmp: string, mockHome: string, installBin: string, installRoot: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-uninstall-root-'));
    mockHome = path.join(tmp, 'home');
    installRoot = path.join(mockHome, '.claude', 'skills', 'gstack');
    installBin = path.join(installRoot, 'bin');
    fs.mkdirSync(installBin, { recursive: true });
    for (const b of ['gstack-uninstall', 'gstack-config', 'gstack-state-root.sh', 'gstack-lock.sh']) {
      fs.copyFileSync(path.join(ROOT, 'bin', b), path.join(installBin, b));
      fs.chmodSync(path.join(installBin, b), 0o755);
    }
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));
  function uninstall(args: string[], env: Record<string, string>, input?: string) {
    return spawnSync('bash', [path.join(installBin, 'gstack-uninstall'), ...args], {
      cwd: tmp, input, encoding: 'utf-8', timeout: 30_000,
      env: { ...process.env, HOME: mockHome, CODEX_HOME: '', GSTACK_SETTINGS_FILE: path.join(mockHome, 'settings.json'),
        GSTACK_HOME: '', GSTACK_STATE_ROOT: '', GSTACK_STATE_DIR: '', CLAUDE_PLUGIN_DATA: '', ...env } as Record<string, string>,
    });
  }

  for (const mode of ['--force', 'interactive'] as const) {
    test(`a custom GSTACK_HOME root is left in place with the removal command (${mode}); $HOME/.gstack goes`, () => {
      const custom = path.join(tmp, 'custom-state');
      fs.mkdirSync(path.join(custom, 'projects'), { recursive: true });
      fs.mkdirSync(path.join(mockHome, '.gstack'), { recursive: true });
      const r = mode === '--force' ? uninstall(['--force'], { GSTACK_HOME: custom }) : uninstall([], { GSTACK_HOME: custom }, 'y\n');
      expect(r.status).toBe(0);
      expect(r.stderr).toContain(`left in place: ${custom} (selected by GSTACK_HOME=${custom})`);
      expect(r.stderr).toContain(`fix: after checking it, remove it with rm -rf -- '${custom}'`);
      expect(r.stderr).toContain('docs/state-root.md');
      expect(fs.existsSync(path.join(custom, 'projects'))).toBe(true);
      expect(fs.existsSync(path.join(mockHome, '.gstack'))).toBe(false);
      if (mode === 'interactive') expect(r.stdout).toContain(`(kept) ${custom}`);
    });
  }

  for (const [label, target] of [['$HOME', () => mockHome], ['/', () => '/'], ['the gstack checkout', () => installRoot]] as const) {
    test(`$HOME/.gstack symlinked to ${label} is refused with exit 2 and a fix line`, () => {
      fs.symlinkSync(target(), path.join(mockHome, '.gstack'));
      const r = uninstall(['--force'], {});
      expect(r.status).toBe(2);
      expect(r.stderr).toContain(`gstack-uninstall: refusing to delete ${path.join(mockHome, '.gstack')}: `);
      expect(r.stderr).toMatch(/^fix: .*docs\/state-root\.md/m);
      expect(fs.existsSync(path.join(installBin, 'gstack-uninstall'))).toBe(true);
      expect(fs.lstatSync(path.join(mockHome, '.gstack')).isSymbolicLink()).toBe(true);
    });
  }

  test('--keep-state deletes nothing and never refuses', () => {
    const custom = path.join(tmp, 'custom-state');
    fs.mkdirSync(custom, { recursive: true });
    fs.symlinkSync(mockHome, path.join(mockHome, '.gstack'));
    const r = uninstall(['--force', '--keep-state'], { GSTACK_HOME: custom });
    expect(r.status).toBe(0);
    expect(r.stderr).not.toContain('left in place:');
    expect(fs.existsSync(custom)).toBe(true);
    expect(fs.lstatSync(path.join(mockHome, '.gstack')).isSymbolicLink()).toBe(true);
  });
});

// Value: protects=a repo's tracked .gstack/ policy files and the uncommitted work in its .gstack-worktrees/ checkouts;
//   fails_when=uninstall removes per-project state without checking --keep-state, git-tracked files, or dirty worktrees;
//   why_new=GSTA-461 item 9 (data loss under --keep-state); seam=none; no_claim=a real gstack install (temp HOME and state root)
describe('per-project state: tracked files and dirty worktrees survive (GSTA-461 item 9)', () => {
  let tmp: string, home: string, repo: string, gitEnv: Record<string, string>;
  const git = (args: string[], cwd = repo) => {
    const r = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf-8', timeout: 30_000, env: gitEnv });
    expect(r.status).toBe(0);
    return r.stdout;
  };
  const uninstall = (args: string[]) => spawnSync('bash', [UNINSTALL, ...args], {
    cwd: repo, encoding: 'utf-8', timeout: 30_000,
    env: { ...gitEnv, HOME: home, CODEX_HOME: '', GSTACK_DIR: path.join(home, '.claude', 'skills', 'gstack'),
      GSTACK_SETTINGS_FILE: path.join(home, 'settings.json'),
      GSTACK_HOME: '', GSTACK_STATE_ROOT: path.join(home, '.gstack'), GSTACK_STATE_DIR: '', CLAUDE_PLUGIN_DATA: '' },
  });
  const worktree = path.join('.gstack-worktrees', 'run-1', 'lane-1');

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-uninstall-proj-')));
    home = path.join(tmp, 'home');
    repo = path.join(tmp, 'proj');
    fs.writeFileSync(path.join(tmp, 'gitconfig'), '');
    gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: path.join(tmp, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' } as Record<string, string>;
    fs.mkdirSync(path.join(home, '.claude', 'skills', 'gstack'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'skills', 'gstack', 'SKILL.md'), 'test');
    fs.mkdirSync(path.join(home, '.gstack'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.gstack'), { recursive: true });
    git(['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), '.gstack-worktrees/\n');
    fs.writeFileSync(path.join(repo, 'README.md'), 'x\n');
    git(['add', 'README.md']);
    git(['commit', '-q', '-m', 'seed']);
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  function trackPolicyAndAddBrowseState() {
    fs.writeFileSync(path.join(repo, '.gstack', 'ship-policy.json'), '{"merge":"direct"}\n');
    git(['add', '.gstack/ship-policy.json']);
    git(['commit', '-q', '-m', 'policy']);
    fs.writeFileSync(path.join(repo, '.gstack', '.gitignore'), '*\n');
    fs.writeFileSync(path.join(repo, '.gstack', 'browse.json'), '{}\n');
  }
  function addWorktree(dirty: boolean) {
    git(['worktree', 'add', '-q', '--detach', worktree, 'HEAD']);
    if (dirty) fs.writeFileSync(path.join(repo, worktree, 'wip.txt'), 'unsaved work\n');
  }

  test('--keep-state keeps the repo .gstack/ and every .gstack-worktrees/ checkout', () => {
    trackPolicyAndAddBrowseState();
    addWorktree(true);
    const r = uninstall(['--force', '--keep-state']);
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain(`${repo}/.gstack`);
    expect(fs.existsSync(path.join(repo, '.gstack', 'browse.json'))).toBe(true);
    expect(git(['status', '--short'])).toBe('');
    expect(fs.readFileSync(path.join(repo, worktree, 'wip.txt'), 'utf-8')).toBe('unsaved work\n');
    expect(fs.existsSync(path.join(home, '.claude', 'skills', 'gstack'))).toBe(false);
  });

  test('a plain uninstall keeps git-tracked .gstack files and removes the ignored browse state', () => {
    trackPolicyAndAddBrowseState();
    fs.writeFileSync(path.join(repo, '.gstack', 'ship-policy.json'), '{"merge":"queue"}\n');
    const r = uninstall(['--force']);
    expect(r.status).toBe(0);
    expect(fs.readFileSync(path.join(repo, '.gstack', 'ship-policy.json'), 'utf-8')).toBe('{"merge":"queue"}\n');
    expect(fs.existsSync(path.join(repo, '.gstack', 'browse.json'))).toBe(false);
    expect(git(['status', '--short', '--', '.gstack'])).toBe(' M .gstack/ship-policy.json\n');
    expect(r.stderr).toContain('kept git-tracked files');
  });

  test('a dirty worktree stops a plain uninstall before anything is removed, naming the worktree and the fix', () => {
    trackPolicyAndAddBrowseState();
    addWorktree(true);
    const r = uninstall(['--force']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${path.join(repo, worktree)}: it has uncommitted changes`);
    expect(r.stderr).toMatch(/^fix: .*--keep-state.*--force-worktrees/m);
    expect(fs.readFileSync(path.join(repo, worktree, 'wip.txt'), 'utf-8')).toBe('unsaved work\n');
    expect(fs.existsSync(path.join(repo, '.gstack', 'browse.json'))).toBe(true);
    expect(fs.existsSync(path.join(home, '.claude', 'skills', 'gstack'))).toBe(true);
    expect(fs.existsSync(path.join(home, '.gstack'))).toBe(true);
  });

  test('--force-worktrees removes a dirty worktree and prunes its registration', () => {
    addWorktree(true);
    const r = uninstall(['--force', '--force-worktrees']);
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(repo, '.gstack-worktrees'))).toBe(false);
    expect(git(['worktree', 'list', '--porcelain'])).not.toContain('lane-1');
  });

  test('a missing worktree outside .gstack-worktrees keeps its registration and its commits', () => {
    addWorktree(false);
    const away = path.join(tmp, 'usb', 'wt');
    git(['worktree', 'add', '-q', '--detach', away, 'HEAD']);
    git(['commit', '-q', '--allow-empty', '-m', 'unique detached work'], away);
    const head = git(['rev-parse', 'HEAD'], away).trim();
    fs.renameSync(path.join(tmp, 'usb'), path.join(tmp, 'usb.unmounted'));
    const r = uninstall(['--force']);
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(repo, '.gstack-worktrees'))).toBe(false);
    const list = git(['worktree', 'list', '--porcelain']);
    expect(list).toContain(`worktree ${away}\nHEAD ${head}\n`);
    expect(list).not.toContain('lane-1');
  });

  test('status.showUntrackedFiles=no does not hide a new file in a worktree', () => {
    addWorktree(true);
    git(['config', 'status.showUntrackedFiles', 'no']);
    const r = uninstall(['--force']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${path.join(repo, worktree)}: it has uncommitted changes`);
    expect(fs.existsSync(path.join(repo, worktree, 'wip.txt'))).toBe(true);
  });

  test('a dirty worktree still stops the uninstall after the repo is moved', () => {
    addWorktree(true);
    const moved = path.join(tmp, 'moved');
    fs.renameSync(repo, moved);
    repo = moved;
    const r = uninstall(['--force']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${path.join(moved, worktree)}: it is not a registered worktree of this repository`);
    expect(fs.readFileSync(path.join(moved, worktree, 'wip.txt'), 'utf-8')).toBe('unsaved work\n');
  });

  test('a checkout name with a newline never turns into a relative delete', () => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'app.txt'), 'app\n');
    git(['add', 'src/app.txt']);
    git(['commit', '-q', '-m', 'src']);
    fs.mkdirSync(path.join(repo, '.gstack-worktrees', 'x\nsrc', '.git'), { recursive: true });
    const r = uninstall(['--force']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('refusing to delete');
    expect(fs.readFileSync(path.join(repo, 'src', 'app.txt'), 'utf-8')).toBe('app\n');
  });

  const linkGone = () => {
    try { fs.lstatSync(path.join(repo, '.gstack-worktrees')); return false; } catch { return true; }
  };

  test('a symlinked .gstack-worktrees is unlinked, never followed, even when a checkout behind it has unique commits', () => {
    const store = path.join(repo, 'worktree-store');
    fs.mkdirSync(store);
    fs.symlinkSync(store, path.join(repo, '.gstack-worktrees'));
    addWorktree(false);
    git(['commit', '-q', '--allow-empty', '-m', 'wip'], path.join(repo, worktree));
    const r = uninstall(['--force']);
    expect(r.status).toBe(0);
    expect(linkGone()).toBe(true);
    expect(fs.existsSync(path.join(store, 'run-1', 'lane-1', 'README.md'))).toBe(true);
    expect(git(['worktree', 'list', '--porcelain'])).toContain(`worktree ${path.join(store, 'run-1', 'lane-1')}\n`);
  });

  test('a .gstack-worktrees symlink to a folder inside the repo keeps the worktrees behind it and their ignored files', () => {
    fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.claude/worktrees/\n.env\n');
    const feat = path.join(repo, '.claude', 'worktrees', 'feat');
    git(['worktree', 'add', '-q', '-b', 'feat', feat]);
    fs.writeFileSync(path.join(feat, '.env'), 'SECRET=1\n');
    fs.symlinkSync('.claude/worktrees', path.join(repo, '.gstack-worktrees'));
    const r = uninstall(['--force']);
    expect(r.status).toBe(0);
    expect(linkGone()).toBe(true);
    expect(fs.readFileSync(path.join(feat, '.env'), 'utf-8')).toBe('SECRET=1\n');
    expect(git(['worktree', 'list', '--porcelain'])).toContain(`worktree ${feat}\n`);
  });

  for (const flags of [['--force'], ['--force', '--force-worktrees']]) {
    test(`a .gstack-worktrees symlink to a folder outside the repo is only unlinked by ${flags.join(' ')}`, () => {
      const store = path.join(tmp, 'worktree-store');
      fs.mkdirSync(store);
      git(['worktree', 'add', '-q', '-b', 'feature', path.join(store, 'feature')]);
      fs.symlinkSync(store, path.join(repo, '.gstack-worktrees'));
      const r = uninstall(flags);
      expect(r.status).toBe(0);
      expect(linkGone()).toBe(true);
      expect(fs.existsSync(path.join(store, 'feature', 'README.md'))).toBe(true);
      expect(git(['worktree', 'list', '--porcelain'])).toContain(`worktree ${path.join(store, 'feature')}\n`);
      expect(fs.existsSync(path.join(home, '.claude', 'skills', 'gstack'))).toBe(false);
    });
  }

  test('a .gstack-worktrees symlink to a folder holding the main checkout never deletes the repo', () => {
    fs.symlinkSync(tmp, path.join(repo, '.gstack-worktrees'));
    const r = uninstall(['--force']);
    expect(r.status).toBe(0);
    expect(linkGone()).toBe(true);
    expect(fs.existsSync(path.join(repo, '.git', 'HEAD'))).toBe(true);
    expect(fs.readFileSync(path.join(repo, 'README.md'), 'utf-8')).toBe('x\n');
  });

  test('a repo under .gstack-worktrees never runs its own config commands during the check', () => {
    const nested = path.join(repo, '.gstack-worktrees', 'run-1', 'clone');
    fs.mkdirSync(nested, { recursive: true });
    git(['init', '-q', '-b', 'main'], nested);
    fs.writeFileSync(path.join(nested, 'a.txt'), 'a\n');
    git(['add', 'a.txt'], nested);
    git(['commit', '-q', '-m', 'a'], nested);
    const marker = path.join(tmp, 'fsmonitor-ran');
    git(['config', 'core.fsmonitor', `touch '${marker}'; false`], nested);
    const r = uninstall(['--force']);
    expect(fs.existsSync(marker)).toBe(false);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${nested}: it is not a registered worktree of this repository`);
  });

  test('a .gstack-worktrees that is itself a git repo stops the uninstall and keeps its work', () => {
    git(['init', '-q', '.gstack-worktrees']);
    fs.writeFileSync(path.join(repo, '.gstack-worktrees', 'wip.txt'), 'unsaved work\n');
    const r = uninstall(['--force']);
    expect(r.status).toBe(2);
    expect(fs.readFileSync(path.join(repo, '.gstack-worktrees', 'wip.txt'), 'utf-8')).toBe('unsaved work\n');
  });

  test('a clean worktree holding a commit no branch contains stops the uninstall', () => {
    addWorktree(false);
    git(['commit', '-q', '--allow-empty', '-m', 'wip'], path.join(repo, worktree));
    const r = uninstall(['--force']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${path.join(repo, worktree)}: it has commits no branch or tag contains`);
    expect(fs.existsSync(path.join(repo, worktree))).toBe(true);
  });

  test('a symlink inside .gstack-worktrees to a repo outside is only unlinked by --force --force-worktrees', () => {
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside);
    git(['init', '-q', '-b', 'main'], outside);
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep\n');
    fs.mkdirSync(path.join(repo, '.gstack-worktrees', 'run-1'), { recursive: true });
    fs.symlinkSync(outside, path.join(repo, '.gstack-worktrees', 'run-1', 'lane'));
    const r = uninstall(['--force', '--force-worktrees']);
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(repo, '.gstack-worktrees'))).toBe(false);
    expect(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf-8')).toBe('keep\n');
    expect(fs.existsSync(path.join(outside, '.git', 'HEAD'))).toBe(true);
  });

  test('a dirty worktree nested inside a clean lane stops the uninstall and keeps its edit', () => {
    addWorktree(false);
    const inner = path.join(repo, worktree, '.gstack-worktrees', 'run-2', 'inner');
    git(['worktree', 'add', '-q', '--detach', inner, 'HEAD'], path.join(repo, worktree));
    fs.writeFileSync(path.join(inner, 'README.md'), 'unsaved edit\n');
    const r = uninstall(['--force']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${inner}: it has uncommitted changes`);
    expect(fs.readFileSync(path.join(inner, 'README.md'), 'utf-8')).toBe('unsaved edit\n');
    expect(fs.existsSync(path.join(home, '.claude', 'skills', 'gstack'))).toBe(true);
  });

  test('a clean worktree nested inside a clean lane is removed with its registration', () => {
    addWorktree(false);
    const inner = path.join(repo, worktree, '.gstack-worktrees', 'run-2', 'inner');
    git(['worktree', 'add', '-q', '--detach', inner, 'HEAD'], path.join(repo, worktree));
    const r = uninstall(['--force']);
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(repo, '.gstack-worktrees'))).toBe(false);
    expect(git(['worktree', 'list', '--porcelain'])).not.toContain('.gstack-worktrees');
  });

  test('an initialized submodule inside a clean lane does not stop the uninstall', () => {
    const lib = path.join(tmp, 'lib');
    fs.mkdirSync(lib);
    git(['init', '-q', '-b', 'main'], lib);
    fs.writeFileSync(path.join(lib, 'lib.txt'), 'lib\n');
    git(['add', 'lib.txt'], lib);
    git(['commit', '-q', '-m', 'lib'], lib);
    git(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'vendor/lib']);
    git(['commit', '-q', '-m', 'submodule']);
    addWorktree(false);
    git(['-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init'], path.join(repo, worktree));
    expect(fs.existsSync(path.join(repo, worktree, 'vendor', 'lib', '.git'))).toBe(true);
    const r = uninstall(['--force']);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(repo, '.gstack-worktrees'))).toBe(false);
  });

  test('a submodule inside a clean lane with a commit no remote-tracking branch holds stops the uninstall', () => {
    const lib = path.join(tmp, 'lib');
    fs.mkdirSync(lib);
    git(['init', '-q', '-b', 'main'], lib);
    fs.writeFileSync(path.join(lib, 'lib.txt'), 'lib\n');
    git(['add', 'lib.txt'], lib);
    git(['commit', '-q', '-m', 'lib'], lib);
    git(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'vendor/lib']);
    git(['commit', '-q', '-m', 'submodule']);
    addWorktree(false);
    git(['-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init'], path.join(repo, worktree));
    const sub = path.join(repo, worktree, 'vendor', 'lib');
    const recorded = git(['rev-parse', 'HEAD'], sub).trim();
    git(['switch', '-q', '-c', 'wip'], sub);
    fs.writeFileSync(path.join(sub, 'wip.txt'), 'local only\n');
    git(['add', 'wip.txt'], sub);
    git(['commit', '-q', '-m', 'wip'], sub);
    const wip = git(['rev-parse', 'HEAD'], sub).trim();
    git(['switch', '-q', '--detach', recorded], sub);
    expect(git(['status', '--porcelain', '--ignore-submodules=none'], path.join(repo, worktree))).toBe('');
    const r = uninstall(['--force']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${sub}: it is a submodule with commits no remote-tracking branch contains`);
    expect(git(['cat-file', '-t', wip], sub).trim()).toBe('commit');
  });

  for (const flags of [['--force'], ['--force', '--force-worktrees']]) {
    test(`a locked worktree stops ${flags.join(' ')} and is kept with its registration`, () => {
      addWorktree(false);
      git(['worktree', 'lock', '--reason', 'on a USB disk', worktree]);
      const r = uninstall(flags);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain(`refusing to delete ${path.join(repo, worktree)}: it is locked`);
      expect(r.stderr).toMatch(/^fix: .*git worktree unlock/m);
      expect(fs.existsSync(path.join(repo, worktree, 'README.md'))).toBe(true);
      expect(git(['worktree', 'list', '--porcelain'])).toContain(`worktree ${path.join(repo, worktree)}\n`);
    });
  }

  test('a .gstack that is its own git repo is kept, with the reason, when the project tracks nothing there', () => {
    git(['init', '-q', '-b', 'main'], path.join(repo, '.gstack'));
    fs.writeFileSync(path.join(repo, '.gstack', 'notes.md'), 'mine\n');
    git(['add', 'notes.md'], path.join(repo, '.gstack'));
    git(['commit', '-q', '-m', 'unpushed notes'], path.join(repo, '.gstack'));
    const r = uninstall(['--force']);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain(`kept ${repo}/.gstack/: it holds its own git repository`);
    expect(git(['log', '--format=%s'], path.join(repo, '.gstack'))).toBe('unpushed notes\n');
    expect(fs.existsSync(path.join(home, '.gstack'))).toBe(false);
  });

  test('a worktree edited while the prompt waits is kept: the check runs again before deleting', async () => {
    addWorktree(false);
    const child = spawn('bash', [UNINSTALL], {
      cwd: repo, timeout: 30_000, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...gitEnv, HOME: home, CODEX_HOME: '', GSTACK_DIR: path.join(home, '.claude', 'skills', 'gstack'),
        GSTACK_SETTINGS_FILE: path.join(home, 'settings.json'),
        GSTACK_HOME: '', GSTACK_STATE_ROOT: path.join(home, '.gstack'), GSTACK_STATE_DIR: '', CLAUDE_PLUGIN_DATA: '' },
    });
    let stdout = '', stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.on('data', (d) => {
      stdout += d;
      if (stdout.includes('Continue? [y/N]') && !child.stdin.writableEnded) {
        fs.writeFileSync(path.join(repo, worktree, 'wip.txt'), 'typed during the prompt\n');
        child.stdin.end('y\n');
      }
    });
    const status = await new Promise<number | null>((resolve) => child.on('close', resolve));
    expect(status).toBe(2);
    expect(stderr).toContain(`refusing to delete ${path.join(repo, worktree)}: it has uncommitted changes`);
    expect(stderr).toContain('nothing was removed: a checkout changed while the prompt waited');
    expect(fs.existsSync(path.join(home, '.claude', 'skills', 'gstack'))).toBe(true);
    expect(fs.readFileSync(path.join(repo, worktree, 'wip.txt'), 'utf-8')).toBe('typed during the prompt\n');
  });

  const promptRun = (cwd: string, onPrompt: () => void) => new Promise<{ status: number | null; stderr: string }>((resolve) => {
    const child = spawn('bash', [UNINSTALL], {
      cwd, timeout: 30_000, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...gitEnv, HOME: home, CODEX_HOME: '', GSTACK_DIR: path.join(home, '.claude', 'skills', 'gstack'),
        GSTACK_SETTINGS_FILE: path.join(home, 'settings.json'),
        GSTACK_HOME: '', GSTACK_STATE_ROOT: path.join(home, '.gstack'), GSTACK_STATE_DIR: '', CLAUDE_PLUGIN_DATA: '' },
    });
    let stdout = '', stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.on('data', (d) => {
      stdout += d;
      if (stdout.includes('Continue? [y/N]') && !child.stdin.writableEnded) { onPrompt(); child.stdin.end('y\n'); }
    });
    child.on('close', (status) => resolve({ status, stderr }));
  });
  const makeInstallRepo = () => {
    const install = path.join(home, '.claude', 'skills', 'gstack');
    git(['init', '-q', '-b', 'main'], install);
    fs.writeFileSync(path.join(install, '.git', 'info', 'exclude'), '.gstack-worktrees/\n.gstack/\n');
    git(['add', 'SKILL.md'], install);
    git(['commit', '-q', '-m', 'install'], install);
    // Like a real git-clone install, every commit is on its origin (GST-2303 refuses unpushed ones).
    git(['init', '-q', '--bare', path.join(tmp, 'install-origin.git')], tmp);
    git(['remote', 'add', 'origin', path.join(tmp, 'install-origin.git')], install);
    git(['push', '-q', 'origin', 'main'], install);
    return install;
  };

  test('run from inside the install, a worktree edited during the prompt stops the uninstall before anything is removed', async () => {
    const install = makeInstallRepo();
    const lane = path.join(install, '.gstack-worktrees', 'run-1', 'lane');
    git(['worktree', 'add', '-q', '--detach', lane, 'HEAD'], install);
    const r = await promptRun(install, () => fs.writeFileSync(path.join(lane, 'wip.txt'), 'typed during the prompt\n'));
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${lane}: it has uncommitted changes`);
    expect(fs.readFileSync(path.join(lane, 'wip.txt'), 'utf-8')).toBe('typed during the prompt\n');
    expect(fs.existsSync(path.join(install, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(home, '.gstack'))).toBe(true);
  });

  test('run from inside the install, a .gstack that is its own repo stops the uninstall before anything is removed', () => {
    const install = makeInstallRepo();
    const own = path.join(install, '.gstack');
    fs.mkdirSync(own);
    git(['init', '-q', '-b', 'main'], own);
    fs.writeFileSync(path.join(own, 'notes.md'), 'mine\n');
    git(['add', 'notes.md'], own);
    git(['commit', '-q', '-m', 'unpushed notes'], own);
    const r = spawnSync('bash', [UNINSTALL, '--force'], {
      cwd: install, encoding: 'utf-8', timeout: 30_000,
      env: { ...gitEnv, HOME: home, CODEX_HOME: '', GSTACK_DIR: install, GSTACK_SETTINGS_FILE: path.join(home, 'settings.json'),
        GSTACK_HOME: '', GSTACK_STATE_ROOT: path.join(home, '.gstack'), GSTACK_STATE_DIR: '', CLAUDE_PLUGIN_DATA: '' },
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`${install}/.gstack/ holds its own git repository`);
    expect(git(['log', '--format=%s'], own)).toBe('unpushed notes\n');
    expect(fs.existsSync(path.join(home, '.gstack'))).toBe(true);
  });

  test('run from inside a Cursor install, a .gstack that is its own repo stops the uninstall before anything is removed', () => {
    const install = path.join(home, '.cursor', 'skills', 'gstack');
    fs.mkdirSync(install, { recursive: true });
    fs.writeFileSync(path.join(install, 'SKILL.md'), '<!-- AUTO-GENERATED from SKILL.md.tmpl -->\n');
    git(['init', '-q', '-b', 'main'], install);
    fs.writeFileSync(path.join(install, '.git', 'info', 'exclude'), '.gstack/\n');
    git(['add', 'SKILL.md'], install);
    git(['commit', '-q', '-m', 'install'], install);
    const own = path.join(install, '.gstack');
    fs.mkdirSync(own);
    git(['init', '-q', '-b', 'main'], own);
    fs.writeFileSync(path.join(own, 'notes.md'), 'mine\n');
    git(['add', 'notes.md'], own);
    git(['commit', '-q', '-m', 'unpushed notes'], own);
    const r = spawnSync('bash', [UNINSTALL, '--force'], {
      cwd: install, encoding: 'utf-8', timeout: 30_000,
      env: { ...gitEnv, HOME: home, CODEX_HOME: '', GSTACK_DIR: path.join(home, '.claude', 'skills', 'gstack'), GSTACK_SETTINGS_FILE: path.join(home, 'settings.json'),
        GSTACK_HOME: '', GSTACK_STATE_ROOT: path.join(home, '.gstack'), GSTACK_STATE_DIR: '', CLAUDE_PLUGIN_DATA: '' },
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`${install}/.gstack/ holds its own git repository`);
    expect(git(['log', '--format=%s'], own)).toBe('unpushed notes\n');
    expect(fs.existsSync(path.join(install, 'SKILL.md'))).toBe(true);
  });

  test('a failing git worktree list stops --force --force-worktrees and keeps the checkouts', () => {
    addWorktree(true);
    const realGit = spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf-8', timeout: 30_000 }).stdout.trim();
    const shim = path.join(tmp, 'shim');
    fs.mkdirSync(shim);
    fs.writeFileSync(path.join(shim, 'git'), `#!/bin/sh\ncase " $* " in *" worktree list "*) echo "fatal: broken" >&2; exit 128 ;; esac\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
    const r = spawnSync('bash', [UNINSTALL, '--force', '--force-worktrees'], {
      cwd: repo, encoding: 'utf-8', timeout: 30_000,
      env: { ...gitEnv, PATH: `${shim}:${process.env.PATH}`, HOME: home, CODEX_HOME: '', GSTACK_DIR: path.join(home, '.claude', 'skills', 'gstack'),
        GSTACK_SETTINGS_FILE: path.join(home, 'settings.json'),
        GSTACK_HOME: '', GSTACK_STATE_ROOT: path.join(home, '.gstack'), GSTACK_STATE_DIR: '', CLAUDE_PLUGIN_DATA: '' },
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("git cannot list this repository's worktrees");
    expect(fs.readFileSync(path.join(repo, worktree, 'wip.txt'), 'utf-8')).toBe('unsaved work\n');
    expect(fs.existsSync(path.join(home, '.claude', 'skills', 'gstack'))).toBe(true);
  });

  test('the manual cleanup in docs/uninstall.md never touches a worktree outside the project whose path contains it', () => {
    const doc = fs.readFileSync(path.join(ROOT, 'docs', 'uninstall.md'), 'utf-8');
    const start = doc.indexOf('# 7. Per-project cleanup');
    const block = doc.slice(start, doc.indexOf('\n```', start));
    const external = path.join(tmp, 'mirror') + path.join(repo, '.gstack-worktrees', 'run-1', 'lane');
    git(['worktree', 'add', '-q', '--detach', external, 'HEAD']);
    fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), 'personal.txt\n');
    fs.writeFileSync(path.join(external, 'personal.txt'), 'mine\n');
    const r = spawnSync('bash', ['-c', block], { cwd: repo, encoding: 'utf-8', timeout: 30_000, env: gitEnv });
    expect(r.status).toBe(0);
    expect(fs.readFileSync(path.join(external, 'personal.txt'), 'utf-8')).toBe('mine\n');
    expect(git(['worktree', 'list', '--porcelain'])).toContain(`worktree ${external}\n`);
  });

  test('the manual per-project cleanup in docs/uninstall.md keeps dirty and nested worktrees and tracked policy', () => {
    const doc = fs.readFileSync(path.join(ROOT, 'docs', 'uninstall.md'), 'utf-8');
    const start = doc.indexOf('# 7. Per-project cleanup');
    expect(start).toBeGreaterThan(-1);
    const block = doc.slice(start, doc.indexOf('\n```', start));
    trackPolicyAndAddBrowseState();
    addWorktree(true);
    const lane = path.join(repo, '.gstack-worktrees', 'run-1', 'lane-2');
    git(['worktree', 'add', '-q', '--detach', lane, 'HEAD']);
    const inner = path.join(lane, '.gstack-worktrees', 'run-2', 'inner');
    git(['worktree', 'add', '-q', '--detach', inner, 'HEAD'], lane);
    fs.writeFileSync(path.join(inner, 'README.md'), 'unsaved edit\n');
    const clean = path.join(repo, '.gstack-worktrees', 'run-3', 'lane');
    git(['worktree', 'add', '-q', '--detach', clean, 'HEAD']);
    const r = spawnSync('bash', ['-c', block], { cwd: repo, encoding: 'utf-8', timeout: 30_000, env: gitEnv });
    expect(r.status).toBe(0);
    expect(fs.readFileSync(path.join(repo, worktree, 'wip.txt'), 'utf-8')).toBe('unsaved work\n');
    expect(fs.readFileSync(path.join(inner, 'README.md'), 'utf-8')).toBe('unsaved edit\n');
    expect(fs.existsSync(clean)).toBe(false);
    expect(fs.existsSync(path.join(repo, '.gstack', 'ship-policy.json'))).toBe(true);
    expect(fs.existsSync(path.join(repo, '.gstack', 'browse.json'))).toBe(false);
  });

  test('hold: a plain uninstall still removes untracked .gstack state and clean worktrees entirely', () => {
    fs.writeFileSync(path.join(repo, '.gstack', 'browse.json'), '{}\n');
    fs.mkdirSync(path.join(repo, '.gstack', 'reports'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.gstack', 'reports', 'qa.md'), '# qa\n');
    addWorktree(false);
    const r = uninstall(['--force']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`${repo}/.gstack/`);
    expect(r.stdout).toContain(`${repo}/.gstack-worktrees/`);
    expect(fs.existsSync(path.join(repo, '.gstack'))).toBe(false);
    expect(fs.existsSync(path.join(repo, '.gstack-worktrees'))).toBe(false);
    expect(fs.existsSync(path.join(home, '.gstack'))).toBe(false);
  });
});

// Value: protects=unpushed commits, uncommitted edits, locked worktrees and --keep-state state that sit inside a gstack
//   install root, a project-local install, a Claude per-skill folder or ~/.gstack, whichever repository uninstall runs from;
//   fails_when=uninstall deletes a target without checking every git repository beneath it (GST-2303).
describe('every deletion target is checked for unsaved git work before anything is removed (GST-2303)', () => {
  let tmp: string, home: string, proj: string, install: string, gitEnv: Record<string, string>;
  const git = (args: string[], cwd = proj) => {
    const r = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf-8', timeout: 30_000, env: gitEnv });
    expect(r.status).toBe(0);
    return r.stdout;
  };
  const uninstall = (args: string[], cwd = proj) => spawnSync('bash', [UNINSTALL, ...args], {
    cwd, encoding: 'utf-8', timeout: 30_000,
    env: { ...gitEnv, HOME: home, CODEX_HOME: '', GSTACK_DIR: install, GSTACK_SETTINGS_FILE: path.join(home, 'settings.json'),
      GSTACK_HOME: '', GSTACK_STATE_ROOT: path.join(home, '.gstack'), GSTACK_STATE_DIR: '', CLAUDE_PLUGIN_DATA: '' },
  });
  // A repository with an origin it has pushed everything to, like a real git-clone install.
  const pushedRepo = (dir: string, file = 'SKILL.md', body = 'test\n') => {
    const origin = path.join(tmp, 'origins', path.relative(tmp, dir).replace(/[\\/]/g, '_') + '.git');
    fs.mkdirSync(dir, { recursive: true });
    git(['init', '-q', '--bare', origin], tmp);
    git(['init', '-q', '-b', 'main'], dir);
    fs.writeFileSync(path.join(dir, file), body);
    git(['add', file], dir);
    git(['commit', '-q', '-m', 'seed'], dir);
    git(['remote', 'add', 'origin', origin], dir);
    git(['push', '-q', 'origin', 'main'], dir);
    return dir;
  };
  const unpushedCommit = (dir: string) => {
    fs.writeFileSync(path.join(dir, 'notes.md'), 'mine\n');
    git(['add', 'notes.md'], dir);
    git(['commit', '-q', '-m', 'unpushed notes'], dir);
  };

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-uninstall-targets-')));
    home = path.join(tmp, 'home');
    proj = path.join(tmp, 'proj');
    fs.writeFileSync(path.join(tmp, 'gitconfig'), '');
    gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: path.join(tmp, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' } as Record<string, string>;
    install = pushedRepo(path.join(home, '.claude', 'skills', 'gstack'));
    fs.writeFileSync(path.join(install, '.git', 'info', 'exclude'), '.gstack-worktrees/\n.gstack/\n');
    fs.mkdirSync(path.join(home, '.gstack'), { recursive: true });
    pushedRepo(proj, 'README.md', 'x\n');
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  test('hold: a clean, pushed git-clone install is removed', () => {
    const r = uninstall(['--force']);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(fs.existsSync(install)).toBe(false);
  });

  test('--keep-state run from inside the install refuses instead of deleting its kept .gstack-worktrees lane', () => {
    const lane = path.join(install, '.gstack-worktrees', 'run', 'lane');
    git(['worktree', 'add', '-q', '--detach', lane, 'HEAD'], install);
    const r = uninstall(['--force', '--keep-state'], install);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${install}: it holds ${install}/.gstack-worktrees, which this uninstall keeps`);
    expect(fs.existsSync(path.join(lane, 'SKILL.md'))).toBe(true);
  });

  test('--keep-state run from inside the install refuses instead of deleting its tracked .gstack policy', () => {
    fs.writeFileSync(path.join(install, '.git', 'info', 'exclude'), '');
    fs.mkdirSync(path.join(install, '.gstack'));
    fs.writeFileSync(path.join(install, '.gstack', 'ship-policy.json'), '{}\n');
    git(['add', '.gstack/ship-policy.json'], install);
    git(['commit', '-q', '-m', 'policy'], install);
    git(['push', '-q', 'origin', 'main'], install);
    const r = uninstall(['--force', '--keep-state'], install);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`it holds ${install}/.gstack, which this uninstall keeps`);
    expect(fs.existsSync(path.join(install, '.gstack', 'ship-policy.json'))).toBe(true);
  });

  test('run from an unrelated project, a .gstack repo with unpushed commits inside the global install stops the uninstall', () => {
    const own = path.join(install, '.gstack');
    pushedRepo(own, 'policy.md');
    unpushedCommit(own);
    const r = uninstall(['--force']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${install}: ${own} has commits no remote-tracking branch contains`);
    expect(git(['log', '-1', '--format=%s'], own)).toBe('unpushed notes\n');
    expect(fs.existsSync(path.join(home, '.gstack'))).toBe(true);
  });

  test('the install clone\'s own unpushed commit stops the uninstall', () => {
    unpushedCommit(install);
    const r = uninstall(['--force']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${install}: ${install} has commits no remote-tracking branch contains`);
    expect(fs.existsSync(path.join(install, 'notes.md'))).toBe(true);
  });

  test('a project-local install clone with an uncommitted edit stops the uninstall', () => {
    const local = pushedRepo(path.join(proj, '.claude', 'skills', 'gstack'));
    fs.mkdirSync(path.join(local, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(local, 'bin', 'gstack-uninstall'), '#!/usr/bin/env bash\n');
    git(['add', 'bin/gstack-uninstall'], local);
    git(['commit', '-q', '-m', 'add gstack bin'], local);
    git(['push', '-q', 'origin', 'main'], local);
    fs.writeFileSync(path.join(local, 'SKILL.md'), 'my edit\n');
    const r = uninstall(['--force']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${local}: ${local} has uncommitted changes`);
    expect(fs.readFileSync(path.join(local, 'SKILL.md'), 'utf-8')).toBe('my edit\n');
    expect(fs.existsSync(install)).toBe(true);
  });

  test('a gstack-managed repository with unpushed commits at .agents/skills/gstack-review stops the uninstall', () => {
    const skill = pushedRepo(
      path.join(proj, '.agents', 'skills', 'gstack-review'),
      'SKILL.md',
      '<!-- AUTO-GENERATED from SKILL.md.tmpl -->\n',
    );
    fs.writeFileSync(path.join(skill, 'SKILL.md'), '<!-- AUTO-GENERATED from SKILL.md.tmpl -->\nlocal tweak\n');
    git(['add', 'SKILL.md'], skill);
    git(['commit', '-q', '-m', 'unpushed tweak'], skill);
    const r = uninstall(['--force']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${skill}: ${skill} has commits no remote-tracking branch contains`);
    expect(fs.readFileSync(path.join(skill, 'SKILL.md'), 'utf-8')).toContain('local tweak');
  });

  test('a gstack-generated Claude per-skill folder holding an uncommitted edit stops the uninstall', () => {
    fs.mkdirSync(path.join(install, 'review'));
    fs.writeFileSync(path.join(install, 'review', 'SKILL.md'), 'name: review\n');
    const skill = pushedRepo(path.join(home, '.claude', 'skills', 'review'), 'SKILL.md', '<!-- AUTO-GENERATED from SKILL.md.tmpl -->\n');
    fs.writeFileSync(path.join(skill, 'SKILL.md'), '<!-- AUTO-GENERATED from SKILL.md.tmpl -->\nmy edit\n');
    const r = uninstall(['--force']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${skill}: ${skill} has uncommitted changes`);
    expect(fs.readFileSync(path.join(skill, 'SKILL.md'), 'utf-8')).toContain('my edit');
  });

  test('a repository with unpushed commits under ~/.gstack stops the uninstall', () => {
    const notes = pushedRepo(path.join(home, '.gstack', 'projects', 'notes'), 'README.md');
    unpushedCommit(notes);
    const r = uninstall(['--force']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${path.join(home, '.gstack')}: ${notes} has commits no remote-tracking branch contains`);
    expect(fs.existsSync(path.join(notes, 'notes.md'))).toBe(true);
    expect(fs.existsSync(install)).toBe(true);
  });

  test('a locked worktree of the install clone stops the uninstall, even outside the install', () => {
    const lane = path.join(tmp, 'lane');
    git(['worktree', 'add', '-q', '--detach', lane, 'HEAD'], install);
    git(['worktree', 'lock', lane], install);
    const r = uninstall(['--force']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${install}: ${install} registers the locked worktree ${lane}`);
    expect(fs.existsSync(path.join(install, '.git'))).toBe(true);
  });

  test('a dirty repo behind a .gstack-worktrees symlink into ~/.gstack stops the uninstall', () => {
    const lane = pushedRepo(path.join(home, '.gstack', 'lanes', 'lane1'));
    fs.writeFileSync(path.join(lane, 'SKILL.md'), 'my edit\n');
    fs.symlinkSync(path.join(home, '.gstack', 'lanes'), path.join(proj, '.gstack-worktrees'));
    const r = uninstall(['--force']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${path.join(home, '.gstack')}: ${lane} has uncommitted changes`);
    expect(fs.readFileSync(path.join(lane, 'SKILL.md'), 'utf-8')).toBe('my edit\n');
  });

  test('a shallow stable-channel install advanced by git fetch origin stable is removed', () => {
    fs.rmSync(install, { recursive: true, force: true });
    const origin = path.join(tmp, 'channel-origin.git');
    const seed = pushedRepo(path.join(tmp, 'channel-seed'));
    git(['remote', 'set-url', 'origin', origin], seed);
    git(['init', '-q', '--bare', '-b', 'main', origin], tmp);
    git(['push', '-q', 'origin', 'main'], seed);
    git(['clone', '-q', '--single-branch', '--depth', '1', `file://${origin}`, install], tmp);
    fs.writeFileSync(path.join(seed, 'SKILL.md'), 'release\n');
    git(['commit', '-q', '-am', 'release'], seed);
    git(['push', '-q', 'origin', 'main', 'main:stable'], seed);
    git(['fetch', '-q', 'origin', 'stable'], install);
    git(['merge', '-q', '--ff-only', 'FETCH_HEAD'], install);
    const r = uninstall(['--force']);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(fs.existsSync(install)).toBe(false);
  });

  test('a stable-channel install whose remote URL goes through url.insteadOf is removed', () => {
    fs.rmSync(install, { recursive: true, force: true });
    const origin = path.join(tmp, 'channel-origin.git');
    const seed = pushedRepo(path.join(tmp, 'channel-seed'));
    git(['remote', 'set-url', 'origin', origin], seed);
    git(['init', '-q', '--bare', '-b', 'main', origin], tmp);
    git(['push', '-q', 'origin', 'main'], seed);
    fs.writeFileSync(path.join(tmp, 'gitconfig'), `[url "file://${tmp}/"]\n\tinsteadOf = alias:\n`);
    git(['clone', '-q', '--single-branch', '--depth', '1', 'alias:channel-origin.git', install], tmp);
    fs.writeFileSync(path.join(seed, 'SKILL.md'), 'release\n');
    git(['commit', '-q', '-am', 'release'], seed);
    git(['push', '-q', 'origin', 'main', 'main:stable'], seed);
    git(['fetch', '-q', 'origin', 'stable'], install);
    git(['merge', '-q', '--ff-only', 'FETCH_HEAD'], install);
    const r = uninstall(['--force']);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(fs.existsSync(install)).toBe(false);
  });

  test('a local-only commit that git fetch . HEAD wrote into FETCH_HEAD still stops the uninstall', () => {
    unpushedCommit(install);
    git(['fetch', '-q', '.', 'HEAD'], install);
    const r = uninstall(['--force']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${install}: ${install} has commits no remote-tracking branch contains`);
    expect(fs.existsSync(path.join(install, 'notes.md'))).toBe(true);
  });

  test('on a git older than 2.36 (no worktree list -z) the uninstall refuses and keeps the install', () => {
    const lane = path.join(tmp, 'lane');
    git(['worktree', 'add', '-q', '--detach', lane, 'HEAD'], install);
    git(['worktree', 'lock', lane], install);
    const shim = path.join(tmp, 'oldgit');
    fs.mkdirSync(shim);
    fs.writeFileSync(path.join(shim, 'git'), `#!/bin/bash\ncase " $* " in *" worktree list "*" -z "*) echo "error: unknown switch z" >&2; exit 129 ;; esac\nexec ${JSON.stringify(Bun.which('git'))} "$@"\n`, { mode: 0o755 });
    const r = spawnSync('bash', [UNINSTALL, '--force'], {
      cwd: proj, encoding: 'utf-8', timeout: 30_000,
      env: { ...gitEnv, PATH: `${shim}:${gitEnv.PATH}`, HOME: home, CODEX_HOME: '', GSTACK_DIR: install, GSTACK_SETTINGS_FILE: path.join(home, 'settings.json'),
        GSTACK_HOME: '', GSTACK_STATE_ROOT: path.join(home, '.gstack'), GSTACK_STATE_DIR: '', CLAUDE_PLUGIN_DATA: '' },
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${install}: ${install} has worktrees git cannot list (gstack-uninstall needs git 2.36 or later)`);
    expect(fs.existsSync(path.join(install, '.git'))).toBe(true);
  }, 30_000);
});

describe('locked worktrees are found by NUL-separated paths (GST-2303)', () => {
  let tmp: string, home: string, repo: string, gitEnv: Record<string, string>;
  const git = (args: string[], cwd = repo) => {
    const r = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf-8', timeout: 30_000, env: gitEnv });
    expect(r.status).toBe(0);
    return r.stdout;
  };
  const uninstall = (args: string[]) => spawnSync('bash', [UNINSTALL, ...args], {
    cwd: repo, encoding: 'utf-8', timeout: 30_000,
    env: { ...gitEnv, HOME: home, CODEX_HOME: '', GSTACK_DIR: path.join(home, '.claude', 'skills', 'gstack'),
      GSTACK_SETTINGS_FILE: path.join(home, 'settings.json'),
      GSTACK_HOME: '', GSTACK_STATE_ROOT: path.join(home, '.gstack'), GSTACK_STATE_DIR: '', CLAUDE_PLUGIN_DATA: '' },
  });
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-uninstall-lock-')));
    home = path.join(tmp, 'home');
    repo = path.join(tmp, 'proj');
    fs.writeFileSync(path.join(tmp, 'gitconfig'), '');
    gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: path.join(tmp, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' } as Record<string, string>;
    fs.mkdirSync(path.join(home, '.claude', 'skills', 'gstack'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'skills', 'gstack', 'SKILL.md'), 'test');
    fs.mkdirSync(repo, { recursive: true });
    git(['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), '.gstack-worktrees/\n');
    fs.writeFileSync(path.join(repo, 'README.md'), 'x\n');
    git(['add', 'README.md']);
    git(['commit', '-q', '-m', 'seed']);
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  test('a locked worktree whose path holds a newline survives --force --force-worktrees', () => {
    const lane = path.join(repo, '.gstack-worktrees', 'run', 'lane\nx');
    git(['worktree', 'add', '-q', '--detach', lane, 'HEAD']);
    git(['worktree', 'lock', lane]);
    const r = uninstall(['--force', '--force-worktrees']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('it is locked (git worktree lock)');
    expect(fs.existsSync(path.join(lane, 'README.md'))).toBe(true);
  });

  test('a clean submodule nested inside a clean submodule of a clean lane does not stop the uninstall', () => {
    const inner = path.join(tmp, 'inner');
    fs.mkdirSync(inner);
    git(['init', '-q', '-b', 'main'], inner);
    fs.writeFileSync(path.join(inner, 'a.txt'), 'a\n');
    git(['add', 'a.txt'], inner);
    git(['commit', '-q', '-m', 'inner'], inner);
    const lib = path.join(tmp, 'lib');
    fs.mkdirSync(lib);
    git(['init', '-q', '-b', 'main'], lib);
    git(['submodule', 'add', '-q', inner, 'deps/inner'], lib);
    git(['commit', '-q', '-m', 'lib'], lib);
    git(['submodule', 'add', '-q', lib, 'vendor/lib']);
    git(['commit', '-q', '-m', 'submodule']);
    const lane = path.join(repo, '.gstack-worktrees', 'run', 'lane');
    git(['worktree', 'add', '-q', '--detach', lane, 'HEAD']);
    git(['submodule', 'update', '-q', '--init', '--recursive'], lane);
    expect(fs.existsSync(path.join(lane, 'vendor', 'lib', 'deps', 'inner', 'a.txt'))).toBe(true);
    const r = uninstall(['--force']);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(fs.existsSync(lane)).toBe(false);
  });
});

describe('the manual removal in docs/uninstall.md checks each folder before deleting it (GST-2303)', () => {
  let tmp: string, gitEnv: Record<string, string>;
  const git = (args: string[], cwd: string) => {
    const r = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf-8', timeout: 30_000, env: gitEnv });
    expect(r.status).toBe(0);
  };
  const checkedDelete = (dirs: string[]) => {
    const doc = fs.readFileSync(path.join(ROOT, 'docs', 'uninstall.md'), 'utf-8');
    const start = doc.indexOf('# 0. A delete that stops for unsaved git work');
    expect(start).toBeGreaterThan(-1);
    const helper = doc.slice(start, doc.indexOf('# 1. Stop browse daemons', start));
    return spawnSync('bash', ['-c', `${helper}\ngstack_rm_checked "$@"`, 'doc', ...dirs], { cwd: tmp, encoding: 'utf-8', timeout: 30_000, env: gitEnv });
  };
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-uninstall-doc-')));
    fs.writeFileSync(path.join(tmp, 'gitconfig'), '');
    gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: path.join(tmp, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' } as Record<string, string>;
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  test('a folder holding a repo with an unpushed commit is kept, and a plain folder goes', () => {
    const install = path.join(tmp, 'install');
    const notes = path.join(install, '.gstack');
    fs.mkdirSync(notes, { recursive: true });
    fs.writeFileSync(path.join(install, 'SKILL.md'), 'test\n');
    git(['init', '-q', '-b', 'main'], notes);
    fs.writeFileSync(path.join(notes, 'notes.md'), 'mine\n');
    git(['add', 'notes.md'], notes);
    git(['commit', '-q', '-m', 'unpushed notes'], notes);
    const plain = path.join(tmp, 'plain');
    fs.mkdirSync(plain);
    fs.writeFileSync(path.join(plain, 'SKILL.md'), 'test\n');
    const r = checkedDelete([install, plain]);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain(`kept ${install}: ${notes} has uncommitted changes, unpushed commits or a locked worktree`);
    expect(fs.existsSync(path.join(notes, 'notes.md'))).toBe(true);
    expect(fs.existsSync(plain)).toBe(false);
  });

  test('a local-only commit that git fetch . HEAD wrote into FETCH_HEAD keeps its folder', () => {
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo);
    git(['init', '-q', '-b', 'main'], repo);
    fs.writeFileSync(path.join(repo, 'notes.md'), 'mine\n');
    git(['add', 'notes.md'], repo);
    git(['commit', '-q', '-m', 'local notes'], repo);
    git(['fetch', '-q', '.', 'HEAD'], repo);
    const r = checkedDelete([repo]);
    expect(r.stderr).toContain(`kept ${repo}: ${repo} has uncommitted changes, unpushed commits or a locked worktree`);
    expect(fs.existsSync(path.join(repo, 'notes.md'))).toBe(true);
  });
});

describe('ownership-verified deletion plan, preview parity, local Claude cleanup, and CODEX_HOME', () => {
  const BANNER = '<!-- AUTO-GENERATED from SKILL.md.tmpl - DO NOT EDIT DIRECTLY -->\n';
  const genSkillMd = (name: string) => `---\nname: ${name}\ndescription: generated\n---\n${BANNER}# ${name}\n`;

  let tmp: string;
  let neutralTmp: string;
  let home: string;
  let proj: string;
  let install: string;
  let gitEnv: Record<string, string>;

  const git = (args: string[], cwd = proj) => {
    const r = spawnSync(
      'git',
      ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', ...args],
      { cwd, encoding: 'utf-8', timeout: 30_000, env: gitEnv },
    );
    expect(r.status, r.stderr).toBe(0);
    return r.stdout;
  };

  const runUninstall = (
    args: string[],
    opts: { cwd?: string; env?: Record<string, string>; input?: string } = {},
  ) =>
    spawnSync('bash', [UNINSTALL, ...args], {
      cwd: opts.cwd ?? proj,
      input: opts.input,
      encoding: 'utf-8',
      timeout: 30_000,
      env: {
        ...gitEnv,
        HOME: home,
        CODEX_HOME: '',
        GSTACK_DIR: install,
        GSTACK_SETTINGS_FILE: path.join(home, 'settings.json'),
        GSTACK_HOME: '',
        GSTACK_STATE_ROOT: path.join(home, '.gstack'),
        GSTACK_STATE_DIR: '',
        CLAUDE_PLUGIN_DATA: '',
        ...(opts.env ?? {}),
      },
    });

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-uninstall-plan-')));
    let neutralBase = os.tmpdir();
    if (neutralBase.includes('gstack')) neutralBase = fs.realpathSync('/tmp');
    neutralTmp = fs.realpathSync(fs.mkdtempSync(path.join(neutralBase, 'user-outside-')));
    expect(neutralTmp.includes('gstack')).toBe(false);

    home = path.join(tmp, 'home');
    proj = path.join(tmp, 'proj');
    install = path.join(home, '.claude', 'skills', 'gstack');
    fs.writeFileSync(path.join(tmp, 'gitconfig'), '');
    gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: path.join(tmp, 'gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
    } as Record<string, string>;

    for (const skill of ['review', 'ship', 'qa']) {
      fs.mkdirSync(path.join(install, skill), { recursive: true });
      fs.writeFileSync(path.join(install, skill, 'SKILL.md'), genSkillMd(skill));
    }
    fs.writeFileSync(path.join(install, 'SKILL.md'), genSkillMd('gstack'));
    fs.mkdirSync(path.join(home, '.gstack'), { recursive: true });

    fs.mkdirSync(proj, { recursive: true });
    git(['init', '-q', '-b', 'main'], proj);
    fs.writeFileSync(path.join(proj, 'README.md'), 'seed\n');
    git(['add', 'README.md'], proj);
    git(['commit', '-q', '-m', 'seed'], proj);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(neutralTmp, { recursive: true, force: true });
  });

  test('staged-plus-unstaged user .factory/skills/gstack-notes/SKILL.md survives with preview parity and unchanged AM git status', () => {
    // Genuine gstack-managed entry alongside user-authored gstack-notes
    const managed = path.join(proj, '.factory', 'skills', 'gstack-review');
    fs.mkdirSync(managed, { recursive: true });
    fs.writeFileSync(path.join(managed, 'SKILL.md'), genSkillMd('gstack-review'));

    const userNotes = path.join(proj, '.factory', 'skills', 'gstack-notes');
    fs.mkdirSync(userNotes, { recursive: true });
    fs.writeFileSync(path.join(userNotes, 'SKILL.md'), '# my staged factory notes\n');
    git(['add', '.factory/skills/gstack-notes/SKILL.md'], proj);
    fs.writeFileSync(path.join(userNotes, 'SKILL.md'), '# my staged factory notes\n# unstaged edit\n');
    expect(git(['status', '--short', '--', '.factory/skills/gstack-notes'], proj)).toBe('AM .factory/skills/gstack-notes/SKILL.md\n');

    const r = runUninstall([], { input: 'y\n' });
    expect(r.status, r.stderr).toBe(0);

    // Preview parity: preview must list managed removal and must not list user notes for removal.
    const promptIdx = r.stdout.indexOf('Continue? [y/N]');
    expect(promptIdx).toBeGreaterThan(-1);
    const preview = r.stdout.slice(0, promptIdx);
    const leftIdx = preview.indexOf('Left in place');
    const removeSection = leftIdx >= 0 ? preview.slice(0, leftIdx) : preview;
    expect(removeSection).toContain(managed);
    expect(removeSection).not.toContain('gstack-notes');
    expect(leftIdx).toBeGreaterThan(-1);
    expect(preview.slice(leftIdx)).toContain(userNotes);

    // Managed entry removed; user-authored entry completely untouched with AM status preserved.
    expect(fs.existsSync(managed)).toBe(false);
    expect(fs.readFileSync(path.join(userNotes, 'SKILL.md'), 'utf-8')).toBe(
      '# my staged factory notes\n# unstaged edit\n',
    );
    expect(git(['status', '--short'], proj)).toBe('AM .factory/skills/gstack-notes/SKILL.md\n');
    expect(r.stderr).toContain('left in place');
    expect(r.stderr).toContain(userNotes);
  });

  test('gstack-managed .factory/skills/gstack-review with staged+unstaged edits in the enclosing git repo is refused before removing anything', () => {
    const managed = path.join(proj, '.factory', 'skills', 'gstack-review');
    fs.mkdirSync(managed, { recursive: true });
    fs.writeFileSync(path.join(managed, 'SKILL.md'), genSkillMd('gstack-review'));
    git(['add', '.factory/skills/gstack-review/SKILL.md'], proj);
    fs.appendFileSync(path.join(managed, 'SKILL.md'), '\nlocal custom note\n');
    expect(git(['status', '--short'], proj)).toBe('AM .factory/skills/gstack-review/SKILL.md\n');

    const r = runUninstall(['--force']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('refusing to delete');
    expect(r.stderr).toContain(managed);
    expect(fs.readFileSync(path.join(managed, 'SKILL.md'), 'utf-8')).toContain('local custom note');
    expect(git(['status', '--short'], proj)).toBe('AM .factory/skills/gstack-review/SKILL.md\n');
    expect(fs.existsSync(install)).toBe(true);
    expect(fs.existsSync(path.join(home, '.gstack'))).toBe(true);
  });

  test('gstack-managed cleanly tracked skill in the enclosing git repo is refused before removing anything', () => {
    const managed = path.join(proj, '.agents', 'skills', 'gstack-review');
    fs.mkdirSync(managed, { recursive: true });
    fs.writeFileSync(path.join(managed, 'SKILL.md'), genSkillMd('gstack-review'));
    git(['add', '.agents/skills/gstack-review/SKILL.md'], proj);
    git(['commit', '-q', '-m', 'track review skill'], proj);

    const r = runUninstall(['--force']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('refusing to delete');
    expect(r.stderr).toContain(managed);
    expect(fs.existsSync(path.join(managed, 'SKILL.md'))).toBe(true);
    expect(git(['status', '--short'], proj)).toBe('');
    expect(fs.existsSync(install)).toBe(true);
  });

  test('untracked user gstack-notes, non-gstack symlinks, plain files, and mixed dirs survive across .agents, .factory, Codex, Factory, and Kiro while genuine gstack entries go', () => {
    // External non-gstack target for user symlinks (neutral path, no banner)
    const outsideNotes = path.join(neutralTmp, 'personal-notes');
    fs.mkdirSync(outsideNotes, { recursive: true });
    fs.writeFileSync(path.join(outsideNotes, 'SKILL.md'), '# personal notes\n');

    // Rendered gstack target inside checkout for genuine host symlinks
    const renderReview = path.join(install, '.agents', 'skills', 'gstack-review');
    fs.mkdirSync(renderReview, { recursive: true });
    fs.writeFileSync(path.join(renderReview, 'SKILL.md'), genSkillMd('gstack-review'));

    const namespaces = [
      { name: 'agents', dir: path.join(proj, '.agents', 'skills'), useSymlink: false },
      { name: 'project-factory', dir: path.join(proj, '.factory', 'skills'), useSymlink: false },
      { name: 'codex', dir: path.join(home, '.codex', 'skills'), useSymlink: true },
      { name: 'factory', dir: path.join(home, '.factory', 'skills'), useSymlink: true },
      { name: 'kiro', dir: path.join(home, '.kiro', 'skills'), useSymlink: false },
    ];

    for (const ns of namespaces) {
      fs.mkdirSync(ns.dir, { recursive: true });

      // Genuine gstack runtime root
      const rootDir = path.join(ns.dir, 'gstack');
      fs.mkdirSync(rootDir, { recursive: true });
      fs.writeFileSync(path.join(rootDir, 'SKILL.md'), genSkillMd('gstack'));
      fs.writeFileSync(path.join(rootDir, '.source-path'), install + '\n');

      // Genuine gstack skill (symlink or bannered copy)
      const managed = path.join(ns.dir, 'gstack-review');
      if (ns.useSymlink) {
        fs.symlinkSync(renderReview, managed);
      } else {
        fs.mkdirSync(managed, { recursive: true });
        fs.writeFileSync(path.join(managed, 'SKILL.md'), genSkillMd('gstack-review'));
      }

      // User-authored gstack-notes dir (no banner)
      const userNotes = path.join(ns.dir, 'gstack-notes');
      fs.mkdirSync(userNotes, { recursive: true });
      fs.writeFileSync(path.join(userNotes, 'SKILL.md'), '# user notes\n');

      // User-owned symlink pointing outside gstack
      fs.symlinkSync(outsideNotes, path.join(ns.dir, 'gstack-link'));

      // User-authored plain file matching gstack*
      fs.writeFileSync(path.join(ns.dir, 'gstack-todo.md'), '# my todo\n');

      // Mixed directory: generated SKILL.md + user's own extra file
      const mixed = path.join(ns.dir, 'gstack-mixed');
      fs.mkdirSync(mixed, { recursive: true });
      fs.writeFileSync(path.join(mixed, 'SKILL.md'), genSkillMd('gstack-mixed'));
      fs.writeFileSync(path.join(mixed, 'my-custom-notes.md'), '# do not delete\n');
    }

    const r = runUninstall(['--force']);
    expect(r.status, r.stderr).toBe(0);

    for (const ns of namespaces) {
      expect(fs.existsSync(path.join(ns.dir, 'gstack')), `${ns.name}: runtime root removed`).toBe(false);
      expect(fs.existsSync(path.join(ns.dir, 'gstack-review')), `${ns.name}: managed skill removed`).toBe(false);
      expect(fs.readFileSync(path.join(ns.dir, 'gstack-notes', 'SKILL.md'), 'utf-8'), `${ns.name}: user notes kept`).toBe('# user notes\n');
      expect(fs.lstatSync(path.join(ns.dir, 'gstack-link')).isSymbolicLink(), `${ns.name}: user symlink kept`).toBe(true);
      expect(fs.readFileSync(path.join(ns.dir, 'gstack-todo.md'), 'utf-8'), `${ns.name}: plain file kept`).toBe('# my todo\n');
      expect(fs.readFileSync(path.join(ns.dir, 'gstack-mixed', 'my-custom-notes.md'), 'utf-8'), `${ns.name}: mixed dir kept`).toBe('# do not delete\n');

      expect(r.stderr).toContain(path.join(ns.dir, 'gstack-notes'));
      expect(r.stderr).toContain(path.join(ns.dir, 'gstack-link'));
      expect(r.stderr).toContain(path.join(ns.dir, 'gstack-todo.md'));
      expect(r.stderr).toContain(path.join(ns.dir, 'gstack-mixed'));
    }
    expect(fs.readFileSync(path.join(outsideNotes, 'SKILL.md'), 'utf-8')).toBe('# personal notes\n');
    expect(r.stderr).toContain('left in place');
  });

  test('project-local .claude/skills removes inner SKILL.md links, copied _gstack-command, and top-level links while keeping unrelated siblings and mixed dirs', () => {
    const localSkills = path.join(proj, '.claude', 'skills');
    const localGstack = path.join(localSkills, 'gstack');
    for (const skill of ['review', 'ship', 'qa']) {
      fs.mkdirSync(path.join(localGstack, skill, 'sections'), { recursive: true });
      fs.writeFileSync(path.join(localGstack, skill, 'SKILL.md'), genSkillMd(skill));
      fs.writeFileSync(path.join(localGstack, skill, 'sections', 'part.md'), BANNER + '# part\n');
    }
    fs.writeFileSync(path.join(localGstack, 'SKILL.md'), genSkillMd('gstack'));

    // Standard real-dir + inner SKILL.md symlink + runtime asset link + marker
    const localReview = path.join(localSkills, 'review');
    fs.mkdirSync(localReview, { recursive: true });
    fs.symlinkSync(path.join(localGstack, 'review', 'SKILL.md'), path.join(localReview, 'SKILL.md'));
    fs.symlinkSync(path.join(localGstack, 'review', 'sections'), path.join(localReview, 'sections'));
    fs.writeFileSync(path.join(localReview, '.gstack-owned'), localGstack + '\n');

    // Relative inner SKILL.md symlink (prefixed)
    const localShip = path.join(localSkills, 'gstack-ship');
    fs.mkdirSync(localShip, { recursive: true });
    fs.symlinkSync('../gstack/ship/SKILL.md', path.join(localShip, 'SKILL.md'));

    // Copied _gstack-command alias dir
    const aliasDir = path.join(localSkills, '_gstack-command');
    fs.mkdirSync(aliasDir, { recursive: true });
    fs.writeFileSync(path.join(aliasDir, 'SKILL.md'), genSkillMd('_gstack-command'));
    fs.writeFileSync(path.join(aliasDir, '.gstack-owned'), localGstack + '\n');

    // Legacy top-level symlink
    const legacyLink = path.join(localSkills, 'legacy-review');
    fs.symlinkSync('gstack/review', legacyLink);

    // Unrelated user sibling skill
    const teamSkill = path.join(localSkills, 'my-team-skill');
    fs.mkdirSync(teamSkill, { recursive: true });
    fs.writeFileSync(path.join(teamSkill, 'SKILL.md'), '# our team skill\n');

    // Mixed directory: gstack SKILL.md symlink + user file
    const mixedQa = path.join(localSkills, 'qa');
    fs.mkdirSync(mixedQa, { recursive: true });
    fs.symlinkSync(path.join(localGstack, 'qa', 'SKILL.md'), path.join(mixedQa, 'SKILL.md'));
    fs.writeFileSync(path.join(mixedQa, 'my-qa-notes.md'), '# keep me\n');

    const r = runUninstall([], { input: 'y\n' });
    expect(r.status, r.stderr).toBe(0);

    const preview = r.stdout.slice(0, r.stdout.indexOf('Continue? [y/N]'));
    expect(preview).toContain(localGstack);
    expect(preview).toContain(localReview);
    expect(preview).toContain(localShip);
    expect(preview).toContain(aliasDir);
    expect(preview).toContain(legacyLink);

    expect(fs.existsSync(localGstack)).toBe(false);
    expect(fs.existsSync(localReview)).toBe(false);
    expect(fs.existsSync(localShip)).toBe(false);
    expect(fs.existsSync(aliasDir)).toBe(false);
    expect(() => fs.lstatSync(legacyLink)).toThrow();

    expect(fs.readFileSync(path.join(teamSkill, 'SKILL.md'), 'utf-8')).toBe('# our team skill\n');
    expect(fs.readFileSync(path.join(mixedQa, 'my-qa-notes.md'), 'utf-8')).toBe('# keep me\n');
    expect(r.stderr).toContain('left in place');
    expect(r.stderr).toContain(mixedQa);
  });

  test('project-local .claude/skills cleans inner SKILL.md links and _gstack-command even without a local gstack directory', () => {
    const localSkills = path.join(proj, '.claude', 'skills');
    const localReview = path.join(localSkills, 'review');
    fs.mkdirSync(localReview, { recursive: true });
    fs.symlinkSync(path.join(install, 'review', 'SKILL.md'), path.join(localReview, 'SKILL.md'));

    const aliasDir = path.join(localSkills, '_gstack-command');
    fs.mkdirSync(aliasDir, { recursive: true });
    fs.writeFileSync(path.join(aliasDir, 'SKILL.md'), genSkillMd('_gstack-command'));

    const teamSkill = path.join(localSkills, 'team-helper');
    fs.mkdirSync(teamSkill, { recursive: true });
    fs.writeFileSync(path.join(teamSkill, 'SKILL.md'), '# team helper\n');

    const r = runUninstall(['--force']);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(localReview)).toBe(false);
    expect(fs.existsSync(aliasDir)).toBe(false);
    expect(fs.readFileSync(path.join(teamSkill, 'SKILL.md'), 'utf-8')).toBe('# team helper\n');
  });

  test('custom CODEX_HOME skills are previewed and cleaned without touching $HOME/.codex/skills', () => {
    const customCodex = path.join(tmp, 'custom-codex');
    const customSkills = path.join(customCodex, 'skills');
    fs.mkdirSync(path.join(customSkills, 'gstack'), { recursive: true });
    fs.writeFileSync(path.join(customSkills, 'gstack', 'SKILL.md'), genSkillMd('gstack'));
    fs.writeFileSync(path.join(customSkills, 'gstack', '.source-path'), install + '\n');

    const renderReview = path.join(install, '.agents', 'skills', 'gstack-review');
    fs.mkdirSync(renderReview, { recursive: true });
    fs.writeFileSync(path.join(renderReview, 'SKILL.md'), genSkillMd('gstack-review'));
    fs.symlinkSync(renderReview, path.join(customSkills, 'gstack-review'));

    const customNotes = path.join(customSkills, 'gstack-notes');
    fs.mkdirSync(customNotes, { recursive: true });
    fs.writeFileSync(path.join(customNotes, 'SKILL.md'), '# custom codex notes\n');

    // Separate default ~/.codex/skills must stay untouched when CODEX_HOME points elsewhere
    const defaultCodexReview = path.join(home, '.codex', 'skills', 'gstack-review');
    fs.mkdirSync(defaultCodexReview, { recursive: true });
    fs.writeFileSync(path.join(defaultCodexReview, 'SKILL.md'), genSkillMd('gstack-review'));

    const r = runUninstall([], { env: { CODEX_HOME: customCodex }, input: 'y\n' });
    expect(r.status, r.stderr).toBe(0);

    const promptIdx = r.stdout.indexOf('Continue? [y/N]');
    expect(promptIdx).toBeGreaterThan(-1);
    const preview = r.stdout.slice(0, promptIdx);
    const leftIdx = preview.indexOf('Left in place');
    const removeSection = leftIdx >= 0 ? preview.slice(0, leftIdx) : preview;
    expect(removeSection).toContain(path.join(customSkills, 'gstack'));
    expect(removeSection).toContain(path.join(customSkills, 'gstack-review'));
    expect(removeSection).not.toContain('gstack-notes');
    expect(removeSection).not.toContain('.codex/skills');

    expect(fs.existsSync(path.join(customSkills, 'gstack'))).toBe(false);
    expect(() => fs.lstatSync(path.join(customSkills, 'gstack-review'))).toThrow();
    expect(fs.readFileSync(path.join(customNotes, 'SKILL.md'), 'utf-8')).toBe('# custom codex notes\n');
    expect(fs.readFileSync(path.join(defaultCodexReview, 'SKILL.md'), 'utf-8')).toContain('gstack-review');
    expect(r.stderr).toContain(customNotes);
  });

  test('custom CODEX_HOME install participates in preflight git-repo safety checks', () => {
    const customCodex = path.join(tmp, 'custom-codex-git');
    const customGstack = path.join(customCodex, 'skills', 'gstack');
    fs.mkdirSync(customGstack, { recursive: true });
    git(['init', '-q', '-b', 'main'], customGstack);
    fs.writeFileSync(path.join(customGstack, 'SKILL.md'), genSkillMd('gstack'));
    git(['add', 'SKILL.md'], customGstack);
    git(['commit', '-q', '-m', 'unpushed local commit'], customGstack);

    const r = runUninstall(['--force'], { env: { CODEX_HOME: customCodex } });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('refusing to delete');
    expect(r.stderr).toContain(customGstack);
    expect(fs.existsSync(path.join(customGstack, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(install)).toBe(true);
  });

  test('a mixed host runtime root containing a user file (README.md) survives even when the real source checkout also has README.md', () => {
    // Give install realistic checkout markers + its own README.md so filename-only matching would fail
    fs.mkdirSync(path.join(install, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(install, 'references'), { recursive: true });
    fs.writeFileSync(path.join(install, 'VERSION'), '1.0.0\n');
    fs.writeFileSync(path.join(install, 'setup'), '#!/usr/bin/env bash\n');
    fs.writeFileSync(path.join(install, 'bin', 'gstack-relink'), '#!/usr/bin/env bash\n');
    fs.writeFileSync(path.join(install, 'README.md'), '# gstack upstream readme\n');
    fs.writeFileSync(path.join(install, 'references', 'doc.md'), '# upstream reference\n');

    const codexRoot = path.join(home, '.codex', 'skills', 'gstack');
    fs.mkdirSync(codexRoot, { recursive: true });
    fs.writeFileSync(path.join(codexRoot, 'SKILL.md'), genSkillMd('gstack'));
    fs.writeFileSync(path.join(codexRoot, '.source-path'), install + '\n');
    fs.writeFileSync(path.join(codexRoot, 'README.md'), '# my personal codex notes\n');

    // A separate clean host root containing an identical copied reference file is removed cleanly
    const factoryRoot = path.join(home, '.factory', 'skills', 'gstack');
    fs.mkdirSync(path.join(factoryRoot, 'references'), { recursive: true });
    fs.writeFileSync(path.join(factoryRoot, 'SKILL.md'), genSkillMd('gstack'));
    fs.writeFileSync(path.join(factoryRoot, '.source-path'), install + '\n');
    fs.writeFileSync(path.join(factoryRoot, 'references', 'doc.md'), '# upstream reference\n');

    const r = runUninstall(['--force']);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(path.join(codexRoot, 'README.md'), 'utf-8')).toBe('# my personal codex notes\n');
    expect(fs.existsSync(factoryRoot)).toBe(false);
    expect(r.stderr).toContain('left in place');
    expect(r.stderr).toContain(codexRoot);
  });

  test('a global mixed Claude skill dir survives untouched while clean siblings are removed', () => {
    const globalSkills = path.join(home, '.claude', 'skills');
    const mixedReview = path.join(globalSkills, 'review');
    fs.mkdirSync(mixedReview, { recursive: true });
    fs.symlinkSync(path.join(install, 'review', 'SKILL.md'), path.join(mixedReview, 'SKILL.md'));
    fs.writeFileSync(path.join(mixedReview, 'personal-notes.md'), '# keep me\n');

    const cleanShip = path.join(globalSkills, 'gstack-ship');
    fs.mkdirSync(cleanShip, { recursive: true });
    fs.symlinkSync(path.join(install, 'ship', 'SKILL.md'), path.join(cleanShip, 'SKILL.md'));

    const r = runUninstall(['--force']);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(cleanShip)).toBe(false);
    expect(fs.readFileSync(path.join(mixedReview, 'personal-notes.md'), 'utf-8')).toBe('# keep me\n');
    expect(r.stderr).toContain('left in place');
    expect(r.stderr).toContain(mixedReview);
  });

  test('a planned skill directory turned mixed while the interactive prompt waits is refused before removing anything', async () => {
    const managed = path.join(proj, '.factory', 'skills', 'gstack-review');
    fs.mkdirSync(managed, { recursive: true });
    fs.writeFileSync(path.join(managed, 'SKILL.md'), genSkillMd('gstack-review'));

    const child = spawn('bash', [UNINSTALL], {
      cwd: proj,
      timeout: 30_000,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...gitEnv,
        HOME: home,
        CODEX_HOME: '',
        GSTACK_DIR: install,
        GSTACK_SETTINGS_FILE: path.join(home, 'settings.json'),
        GSTACK_HOME: '',
        GSTACK_STATE_ROOT: path.join(home, '.gstack'),
        GSTACK_STATE_DIR: '',
        CLAUDE_PLUGIN_DATA: '',
      },
    });
    let stdout = '';
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.on('data', (d) => {
      stdout += d;
      if (stdout.includes('Continue? [y/N]') && !child.stdin.writableEnded) {
        fs.writeFileSync(path.join(managed, 'dropped-mid-prompt.md'), '# saved\n');
        child.stdin.end('y\n');
      }
    });
    const status = await new Promise<number | null>((resolve) => child.on('close', resolve));
    expect(status).toBe(2);
    expect(stderr).toContain('no longer a gstack-only directory');
    expect(stderr).toContain('nothing was removed');
    expect(fs.readFileSync(path.join(managed, 'dropped-mid-prompt.md'), 'utf-8')).toBe('# saved\n');
    expect(fs.existsSync(install)).toBe(true);
  });

  test('rendered project-local Claude skill dirs (.gstack-owned + render/installs + sections/) clean up even when GSTACK_DIR is absent', () => {
    const customSrc = path.join(tmp, 'my-custom-checkout');
    fs.mkdirSync(path.join(customSrc, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(customSrc, 'review', 'sections'), { recursive: true });
    fs.writeFileSync(path.join(customSrc, 'VERSION'), '1.0.0\n');
    fs.writeFileSync(path.join(customSrc, 'setup'), '#!/usr/bin/env bash\n');
    fs.writeFileSync(path.join(customSrc, 'bin', 'gstack-relink'), '#!/usr/bin/env bash\n');
    fs.writeFileSync(path.join(customSrc, 'review', 'SKILL.md'), genSkillMd('review'));
    fs.writeFileSync(path.join(customSrc, 'review', 'checklist.md'), '# checklist\n');
    fs.writeFileSync(path.join(customSrc, 'review', 'sections', 'full-workflow.md'), '# workflow\n');

    const renderDir = path.join(home, '.gstack', 'render', 'installs', 'claude-123456', 'review');
    fs.mkdirSync(path.join(renderDir, 'sections'), { recursive: true });
    fs.writeFileSync(path.join(renderDir, 'SKILL.md'), genSkillMd('review'));
    fs.writeFileSync(path.join(renderDir, 'sections', 'full-workflow.md'), '# rendered workflow\n');

    const localReview = path.join(proj, '.claude', 'skills', 'review');
    fs.mkdirSync(path.join(localReview, 'sections'), { recursive: true });
    fs.writeFileSync(path.join(localReview, '.gstack-owned'), customSrc + '\n');
    fs.symlinkSync(path.join(renderDir, 'SKILL.md'), path.join(localReview, 'SKILL.md'));
    fs.symlinkSync(path.join(customSrc, 'review', 'checklist.md'), path.join(localReview, 'checklist.md'));
    fs.symlinkSync(path.join(renderDir, 'sections', 'full-workflow.md'), path.join(localReview, 'sections', 'full-workflow.md'));

    // Remove the global install so GSTACK_DIR points nowhere; inventory and
    // ownership must still resolve through .gstack-owned and render/installs.
    fs.rmSync(install, { recursive: true, force: true });

    const r = runUninstall(['--force'], { env: { GSTACK_DIR: path.join(tmp, 'nonexistent-gstack') } });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(localReview)).toBe(false);
  });

  test('unowned OpenCode gstack-*.md commands survive and are listed while gstack-managed commands are removed', () => {
    const cmdDir = path.join(home, '.config', 'opencode', 'commands');
    fs.mkdirSync(cmdDir, { recursive: true });
    const managedCmd = path.join(cmdDir, 'gstack-review.md');
    const userCmd = path.join(cmdDir, 'gstack-notes.md');
    fs.writeFileSync(managedCmd, '<!-- gstack-managed command (./setup --host opencode): edits are overwritten -->\n# review\n');
    fs.writeFileSync(userCmd, '# my own opencode slash command\n');

    const r = runUninstall([], { input: 'y\n' });
    expect(r.status, r.stderr).toBe(0);
    const preview = r.stdout.slice(0, r.stdout.indexOf('Continue? [y/N]'));
    const removeSection = preview.slice(0, preview.indexOf('Left in place'));
    expect(removeSection).toContain(managedCmd);
    expect(removeSection).not.toContain(userCmd);
    expect(fs.existsSync(managedCmd)).toBe(false);
    expect(fs.readFileSync(userCmd, 'utf-8')).toBe('# my own opencode slash command\n');
    expect(r.stderr).toContain(userCmd);
  });

  test('a user file nested inside an allowlisted subdir of ~/.codex/skills/gstack survives and keeps the root listed', () => {
    const codexRoot = path.join(home, '.codex', 'skills', 'gstack');
    fs.mkdirSync(path.join(codexRoot, 'references'), { recursive: true });
    fs.writeFileSync(path.join(codexRoot, 'SKILL.md'), genSkillMd('gstack'));
    fs.writeFileSync(path.join(codexRoot, '.source-path'), install + '\n');
    const nestedNote = path.join(codexRoot, 'references', 'my-notes.md');
    fs.writeFileSync(nestedNote, '# personal nested notes\n');

    const r = runUninstall(['--force']);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(nestedNote, 'utf-8')).toBe('# personal nested notes\n');
    expect(r.stderr).toContain('left in place');
    expect(r.stderr).toContain(codexRoot);
  });

  test('when $HOME itself is a git repo, ~/.gstack still runs state_dir preflight and removal instead of being shadowed by proj_state', () => {
    // Initialize $HOME as a dotfiles git repo and place an unpushed git repo inside ~/.gstack
    git(['init', '-q', '-b', 'main'], home);
    const stateDir = path.join(home, '.gstack');
    const nestedRepo = path.join(stateDir, 'repos', 'unpushed');
    fs.mkdirSync(nestedRepo, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'config.yaml'), 'auto_upgrade: true\n');
    git(['init', '-q', '-b', 'main'], nestedRepo);
    fs.writeFileSync(path.join(nestedRepo, 'work.txt'), 'unpushed\n');
    git(['add', 'work.txt'], nestedRepo);
    git(['commit', '-q', '-m', 'unpushed work'], nestedRepo);

    // 1. Unpushed nested repo under ~/.gstack must refuse before deleting anything
    const refused = runUninstall(['--force'], { cwd: home });
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('refusing to delete');
    expect(refused.stderr).toContain(stateDir);
    expect(fs.existsSync(path.join(nestedRepo, 'work.txt'))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, 'config.yaml'))).toBe(true);

    // 2. Once the nested repo is gone (clean ~/.gstack), ~/.gstack is removed as state_dir
    fs.rmSync(nestedRepo, { recursive: true, force: true });
    const removed = runUninstall(['--force'], { cwd: home });
    expect(removed.status, removed.stderr).toBe(0);
    expect(fs.existsSync(stateDir)).toBe(false);
  });

  test('a recursive deletion target containing a gitignored skipped entry refuses before deleting anything', () => {
    // Turn the global install into a clean, pushed git repo that ignores .factory/skills/
    const origin = path.join(tmp, 'install-origin.git');
    git(['init', '-q', '--bare', origin], tmp);
    git(['init', '-q', '-b', 'main'], install);
    fs.writeFileSync(path.join(install, '.gitignore'), '.factory/\n');
    git(['add', '.'], install);
    git(['commit', '-q', '-m', 'seed install'], install);
    git(['remote', 'add', 'origin', origin], install);
    git(['push', '-q', 'origin', 'main'], install);

    const personalNotes = path.join(install, '.factory', 'skills', 'gstack-notes', 'SKILL.md');
    fs.mkdirSync(path.dirname(personalNotes), { recursive: true });
    fs.writeFileSync(personalNotes, '# private notes inside checkout\n');

    const r = runUninstall(['--force'], { cwd: install });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('refusing to delete');
    expect(r.stderr).toContain('which is left in place');
    expect(fs.readFileSync(personalNotes, 'utf-8')).toBe('# private notes inside checkout\n');
  });

  test('unrelated project-local .claude/skills/gstack and non-gstack AUTO-GENERATED banners survive untouched', () => {
    const fakeLocalRoot = path.join(proj, '.claude', 'skills', 'gstack');
    fs.mkdirSync(fakeLocalRoot, { recursive: true });
    fs.writeFileSync(path.join(fakeLocalRoot, 'SKILL.md'), '# unrelated custom skill named gstack\n');
    fs.writeFileSync(path.join(fakeLocalRoot, 'VERSION'), '0.1.0\n');

    const foreignGen = path.join(proj, '.claude', 'skills', 'review');
    fs.mkdirSync(foreignGen, { recursive: true });
    fs.writeFileSync(path.join(foreignGen, 'SKILL.md'), '<!-- AUTO-GENERATED from team.yaml -->\n# team review\n');

    const r = runUninstall(['--force']);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(path.join(fakeLocalRoot, 'SKILL.md'), 'utf-8')).toBe('# unrelated custom skill named gstack\n');
    expect(fs.readFileSync(path.join(foreignGen, 'SKILL.md'), 'utf-8')).toContain('team.yaml');
    expect(r.stderr).toContain(fakeLocalRoot);
    expect(r.stderr).toContain(foreignGen);
  });

  test('a global ~/.claude/skills/gstack symlink replaced by a real dir mid-prompt is refused and never rm -rf-ed', async () => {
    const targetSrc = path.join(tmp, 'real-gstack-target');
    fs.mkdirSync(path.join(targetSrc, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(targetSrc, 'VERSION'), '1.0.0\n');
    fs.writeFileSync(path.join(targetSrc, 'setup'), '#!/usr/bin/env bash\n');
    fs.writeFileSync(path.join(targetSrc, 'bin', 'gstack-relink'), '#!/usr/bin/env bash\n');
    fs.writeFileSync(path.join(targetSrc, 'SKILL.md'), genSkillMd('gstack'));

    fs.rmSync(install, { recursive: true, force: true });
    fs.symlinkSync(targetSrc, install);

    const child = spawn('bash', [UNINSTALL], {
      cwd: proj,
      timeout: 30_000,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...gitEnv,
        HOME: home,
        CODEX_HOME: '',
        GSTACK_DIR: targetSrc,
        GSTACK_SETTINGS_FILE: path.join(home, 'settings.json'),
        GSTACK_HOME: '',
        GSTACK_STATE_ROOT: path.join(home, '.gstack'),
        GSTACK_STATE_DIR: '',
        CLAUDE_PLUGIN_DATA: '',
      },
    });
    let stdout = '';
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.on('data', (d) => {
      stdout += d;
      if (stdout.includes('Continue? [y/N]') && !child.stdin.writableEnded) {
        fs.unlinkSync(install);
        fs.mkdirSync(install, { recursive: true });
        fs.writeFileSync(path.join(install, 'personal.txt'), 'do not delete\n');
        child.stdin.end('y\n');
      }
    });
    const status = await new Promise<number | null>((resolve) => child.on('close', resolve));
    expect(status).toBe(2);
    expect(stderr).toContain('no longer a gstack-managed symlink');
    expect(fs.readFileSync(path.join(install, 'personal.txt'), 'utf-8')).toBe('do not delete\n');
  });

  test('proj_state deletion refuses when a skipped entry lives inside <repo>/.gstack', () => {
    const nestedCodex = path.join(proj, '.gstack', 'codex');
    const userSkill = path.join(nestedCodex, 'skills', 'gstack-notes', 'SKILL.md');
    fs.mkdirSync(path.dirname(userSkill), { recursive: true });
    fs.writeFileSync(userSkill, '# personal skill stored under project .gstack\n');

    const r = runUninstall(['--force'], { env: { CODEX_HOME: nestedCodex } });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('refusing to delete');
    expect(r.stderr).toContain('which is left in place');
    expect(fs.readFileSync(userSkill, 'utf-8')).toBe('# personal skill stored under project .gstack\n');
  });

  test('nested .gstack directory inside a host runtime root is inspected and preserved when non-gstack', () => {
    const codexRoot = path.join(home, '.codex', 'skills', 'gstack');
    const nestedPersonal = path.join(codexRoot, 'references', '.gstack', 'private.md');
    fs.mkdirSync(path.dirname(nestedPersonal), { recursive: true });
    fs.writeFileSync(path.join(codexRoot, '.source-path'), install + '\n');
    fs.writeFileSync(nestedPersonal, '# private notes under nested .gstack\n');

    const r = runUninstall(['--force']);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(nestedPersonal, 'utf-8')).toBe('# private notes under nested .gstack\n');
    expect(r.stderr).toContain('left in place');
    expect(r.stderr).toContain(codexRoot);
  });

  test('foreign ~/.claude/skills/gstack symlink does not authorize unlinking sibling symlinks', () => {
    const foreignTool = path.join(tmp, 'foreign-tool');
    fs.mkdirSync(path.join(foreignTool, 'review'), { recursive: true });
    fs.writeFileSync(path.join(foreignTool, 'review', 'SKILL.md'), '# foreign review skill\n');

    fs.rmSync(install, { recursive: true, force: true });
    fs.symlinkSync(foreignTool, install);
    const siblingLink = path.join(home, '.claude', 'skills', 'review');
    fs.symlinkSync('gstack/review', siblingLink);

    const r = runUninstall(['--force'], { env: { GSTACK_DIR: path.join(tmp, 'real-other-gstack') } });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.lstatSync(install).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(siblingLink).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(foreignTool, 'review', 'SKILL.md'), 'utf-8')).toBe('# foreign review skill\n');
  });

  test('non-git vendored project-local .claude/skills/gstack with extra personal files is left in place', () => {
    const localRoot = path.join(proj, '.claude', 'skills', 'gstack');
    fs.mkdirSync(path.join(localRoot, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(localRoot, 'VERSION'), '1.0.0\n');
    fs.writeFileSync(path.join(localRoot, 'setup'), '#!/usr/bin/env bash\n');
    fs.writeFileSync(path.join(localRoot, 'bin', 'gstack-relink'), '#!/usr/bin/env bash\n');
    fs.writeFileSync(path.join(localRoot, '.source-path'), install + '\n');
    fs.writeFileSync(path.join(localRoot, 'notes.md'), '# personal notes in vendored dir\n');

    const r = runUninstall(['--force']);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(path.join(localRoot, 'notes.md'), 'utf-8')).toBe('# personal notes in vendored dir\n');
    expect(r.stderr).toContain('left in place');
    expect(r.stderr).toContain(localRoot);
  });

  test('OS metadata files (.DS_Store, Thumbs.db, desktop.ini) inside gstack skill dirs do not block cleanup', () => {
    const claudeReview = path.join(home, '.claude', 'skills', 'review');
    fs.mkdirSync(claudeReview, { recursive: true });
    fs.writeFileSync(path.join(claudeReview, 'SKILL.md'), genSkillMd('review'));
    fs.writeFileSync(path.join(claudeReview, '.DS_Store'), 'finder metadata');

    const codexReview = path.join(home, '.codex', 'skills', 'gstack-review');
    fs.mkdirSync(codexReview, { recursive: true });
    fs.writeFileSync(path.join(codexReview, 'SKILL.md'), genSkillMd('gstack-review'));
    fs.writeFileSync(path.join(codexReview, 'Thumbs.db'), 'explorer cache');

    const codexRoot = path.join(home, '.codex', 'skills', 'gstack');
    fs.mkdirSync(codexRoot, { recursive: true });
    fs.writeFileSync(path.join(codexRoot, '.source-path'), install + '\n');
    fs.writeFileSync(path.join(codexRoot, 'desktop.ini'), '[.ShellClassInfo]\n');

    const r = runUninstall(['--force']);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(claudeReview)).toBe(false);
    expect(fs.existsSync(codexReview)).toBe(false);
    expect(fs.existsSync(codexRoot)).toBe(false);
  });
});

describe('relocated state roots nested inside project .gstack/ or .gstack-worktrees/ are never deleted', () => {
  const CHECKPOINT = path.join(ROOT, 'bin', 'gstack-context-checkpoint');
  const genBanner = (name: string) =>
    `---\nname: ${name}\n---\n<!-- AUTO-GENERATED from SKILL.md.tmpl -->\n<!-- Regenerate: bun run gen:skill-docs -->\n# ${name}\n`;

  let tmp: string;
  let home: string;
  let proj: string;
  let install: string;
  let reviewLink: string;
  let codexReview: string;
  let defaultState: string;
  let gitEnv: Record<string, string>;

  const git = (args: string[], cwd = proj) => {
    const r = spawnSync(
      'git',
      ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', ...args],
      { cwd, encoding: 'utf-8', timeout: 30_000, env: gitEnv },
    );
    expect(r.status, r.stderr).toBe(0);
    return r.stdout;
  };

  const makeEnv = (overrides: Record<string, string> = {}): Record<string, string> => ({
    ...gitEnv,
    HOME: home,
    CODEX_HOME: '',
    GSTACK_DIR: install,
    GSTACK_SETTINGS_FILE: path.join(home, 'settings.json'),
    GSTACK_OFFLINE: '1',
    GSTACK_NO_ANALYTICS: '1',
    GSTACK_STATE_ROOT: '',
    GSTACK_HOME: '',
    GSTACK_STATE_DIR: '',
    CLAUDE_PLUGIN_DATA: '',
    CLAUDE_PLUGIN_ROOT: '',
    ...overrides,
  });

  const runUninstall = (
    args: string[],
    opts: { env?: Record<string, string>; cwd?: string; input?: string } = {},
  ) =>
    spawnSync('bash', [UNINSTALL, ...args], {
      cwd: opts.cwd ?? proj,
      input: opts.input,
      encoding: 'utf-8',
      timeout: 30_000,
      env: makeEnv(opts.env),
    });

  const saveAndVerifyCheckpoint = (envOverrides: Record<string, string>, cwd = proj) => {
    const payload = '# Handoff\n## Active Decisions\n- Keep receipts\n';
    const save = spawnSync('bash', [CHECKPOINT, 'save', '--title', 'handoff'], {
      cwd,
      input: payload,
      encoding: 'utf-8',
      timeout: 30_000,
      env: makeEnv(envOverrides),
    });
    expect(save.status, save.stderr).toBe(0);
    const fileMatch = save.stdout.match(/^FILE=(.+)$/m);
    expect(fileMatch, save.stdout).not.toBeNull();
    const filePath = fileMatch![1].trim();
    expect(fs.existsSync(filePath)).toBe(true);
    const savedBytes = fs.readFileSync(filePath);
    expect(savedBytes.toString('utf-8')).toContain('- Keep receipts');

    const restore = spawnSync('bash', [CHECKPOINT, 'restore'], {
      cwd,
      encoding: 'utf-8',
      timeout: 30_000,
      env: makeEnv(envOverrides),
    });
    expect(restore.status, restore.stderr).toBe(0);
    expect(restore.stdout).toContain('SELECTED_FILE:');
    expect(restore.stdout).toContain('- Keep receipts');
    return { filePath, savedBytes };
  };

  const assertCheckpointIntact = (
    filePath: string,
    savedBytes: Buffer,
    envOverrides: Record<string, string>,
    cwd = proj,
  ) => {
    expect(fs.existsSync(filePath)).toBe(true);
    expect(fs.readFileSync(filePath).equals(savedBytes)).toBe(true);
    const restore = spawnSync('bash', [CHECKPOINT, 'restore'], {
      cwd,
      encoding: 'utf-8',
      timeout: 30_000,
      env: makeEnv(envOverrides),
    });
    expect(restore.status, restore.stderr).toBe(0);
    expect(restore.stdout).toContain('SELECTED_FILE:');
    expect(restore.stdout).toContain('- Keep receipts');
    expect(restore.stdout).not.toContain('NO_CHECKPOINTS');
  };

  const assertNoMutations = () => {
    expect(fs.lstatSync(reviewLink).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(install, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(codexReview, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(defaultState, 'config.yaml'))).toBe(true);
    expect(fs.readFileSync(path.join(proj, '.gstack', 'disposable'), 'utf-8')).toBe('scratch\n');
  };

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-uninstall-nested-root-')));
    home = path.join(tmp, 'home');
    proj = path.join(tmp, 'proj');
    fs.writeFileSync(path.join(tmp, 'gitconfig'), '');
    gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: path.join(tmp, 'gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
    } as Record<string, string>;

    install = path.join(home, '.claude', 'skills', 'gstack');
    fs.mkdirSync(path.join(install, 'review'), { recursive: true });
    fs.writeFileSync(path.join(install, 'SKILL.md'), genBanner('gstack'));
    fs.writeFileSync(path.join(install, 'review', 'SKILL.md'), genBanner('review'));
    reviewLink = path.join(home, '.claude', 'skills', 'review');
    fs.symlinkSync('gstack/review', reviewLink);

    codexReview = path.join(home, '.codex', 'skills', 'gstack-review');
    fs.mkdirSync(codexReview, { recursive: true });
    fs.writeFileSync(path.join(codexReview, 'SKILL.md'), genBanner('gstack-review'));

    defaultState = path.join(home, '.gstack');
    fs.mkdirSync(defaultState, { recursive: true });
    fs.writeFileSync(path.join(defaultState, 'config.yaml'), 'telemetry: off\n');

    fs.mkdirSync(path.join(proj, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.gstack', 'disposable'), 'scratch\n');
    git(['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(proj, 'README.md'), 'project\n');
    git(['add', 'README.md']);
    git(['commit', '-q', '-m', 'seed']);
  });

  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  for (const mode of ['interactive', '--force'] as const) {
    test(`nested GSTACK_HOME inside unindexed .gstack/ refuses (exit 2) before any mutation (${mode})`, () => {
      const nestedRoot = path.join(proj, '.gstack', 'personal');
      const env = { GSTACK_HOME: nestedRoot };
      const { filePath, savedBytes } = saveAndVerifyCheckpoint(env);

      const r = mode === '--force'
        ? runUninstall(['--force'], { env })
        : runUninstall([], { env, input: 'y\n' });

      expect(r.status, r.stderr).toBe(2);
      expect(r.stderr).toContain(`refusing to delete ${path.join(proj, '.gstack')}`);
      expect(r.stderr).toContain(nestedRoot);
      expect(r.stderr).toContain('GSTACK_HOME');
      expect(r.stderr).toMatch(/^fix: .*--keep-state.*relocate/m);
      assertNoMutations();
      assertCheckpointIntact(filePath, savedBytes, env);
    });

    test(`nested GSTACK_HOME inside .gstack/ with indexed policy and gitignored state refuses (exit 2) before any mutation (${mode})`, () => {
      const nestedRoot = path.join(proj, '.gstack', 'personal');
      fs.writeFileSync(path.join(proj, '.gstack', 'ship-policy.json'), '{"merge":"direct"}\n');
      fs.writeFileSync(path.join(proj, '.gitignore'), '/.gstack/personal/\n/.gstack/browse.json\n');
      git(['add', '.gstack/ship-policy.json', '.gitignore']);
      git(['commit', '-q', '-m', 'add policy and gitignore']);
      fs.writeFileSync(path.join(proj, '.gstack', 'browse.json'), '{"pid":999999}\n');

      const env = { GSTACK_HOME: nestedRoot };
      const { filePath, savedBytes } = saveAndVerifyCheckpoint(env);

      const r = mode === '--force'
        ? runUninstall(['--force'], { env })
        : runUninstall([], { env, input: 'y\n' });

      expect(r.status, r.stderr).toBe(2);
      expect(r.stderr).toContain(`refusing to delete ${path.join(proj, '.gstack')}`);
      expect(r.stderr).toContain(nestedRoot);
      expect(r.stderr).toContain('GSTACK_HOME');
      expect(r.stderr).toMatch(/^fix: .*--keep-state.*relocate/m);
      assertNoMutations();
      expect(fs.readFileSync(path.join(proj, '.gstack', 'ship-policy.json'), 'utf-8')).toBe('{"merge":"direct"}\n');
      expect(fs.readFileSync(path.join(proj, '.gstack', 'browse.json'), 'utf-8')).toBe('{"pid":999999}\n');
      assertCheckpointIntact(filePath, savedBytes, env);
    });
  }

  test('GSTACK_HOME equal to project .gstack itself refuses (exit 2) before any mutation', () => {
    const projectGstack = path.join(proj, '.gstack');
    const env = { GSTACK_HOME: projectGstack };
    const { filePath, savedBytes } = saveAndVerifyCheckpoint(env);

    const r = runUninstall(['--force'], { env });
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${projectGstack}`);
    expect(r.stderr).toContain('GSTACK_HOME');
    expect(r.stderr).toMatch(/^fix: .*--keep-state.*relocate/m);
    assertNoMutations();
    assertCheckpointIntact(filePath, savedBytes, env);
  });

  test('positive control: external GSTACK_HOME allows ordinary .gstack/ uninstall while preserving checkpoint bytes and restore', () => {
    const externalRoot = path.join(tmp, 'external-state');
    const env = { GSTACK_HOME: externalRoot };
    const { filePath, savedBytes } = saveAndVerifyCheckpoint(env);

    const r = runUninstall([], { env, input: 'y\n' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain(`left in place: ${externalRoot}`);
    expect(fs.existsSync(path.join(proj, '.gstack'))).toBe(false);
    expect(fs.existsSync(install)).toBe(false);
    expect(fs.existsSync(defaultState)).toBe(false);
    assertCheckpointIntact(filePath, savedBytes, env);
  });

  test('positive control: external GSTACK_HOME still cleans gitignored browse state while keeping tracked policy and checkpoint', () => {
    const externalRoot = path.join(tmp, 'external-state-tracked');
    fs.writeFileSync(path.join(proj, '.gstack', 'ship-policy.json'), '{"merge":"direct"}\n');
    fs.writeFileSync(path.join(proj, '.gitignore'), '/.gstack/browse.json\n');
    git(['add', '.gstack/ship-policy.json', '.gitignore']);
    git(['commit', '-q', '-m', 'track policy']);
    fs.writeFileSync(path.join(proj, '.gstack', 'browse.json'), '{}\n');

    const env = { GSTACK_HOME: externalRoot };
    const { filePath, savedBytes } = saveAndVerifyCheckpoint(env);

    const r = runUninstall(['--force'], { env });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(path.join(proj, '.gstack', 'ship-policy.json'), 'utf-8')).toBe('{"merge":"direct"}\n');
    expect(fs.existsSync(path.join(proj, '.gstack', 'browse.json'))).toBe(false);
    expect(fs.existsSync(install)).toBe(false);
    assertCheckpointIntact(filePath, savedBytes, env);
  });

  test('positive control: --keep-state with nested GSTACK_HOME removes skills and preserves checkpoint bytes and restore', () => {
    const nestedRoot = path.join(proj, '.gstack', 'personal');
    const env = { GSTACK_HOME: nestedRoot };
    const { filePath, savedBytes } = saveAndVerifyCheckpoint(env);

    const r = runUninstall(['--force', '--keep-state'], { env });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(install)).toBe(false);
    expect(fs.existsSync(codexReview)).toBe(false);
    expect(() => fs.lstatSync(reviewLink)).toThrow();
    expect(fs.existsSync(defaultState)).toBe(true);
    expect(fs.readFileSync(path.join(proj, '.gstack', 'disposable'), 'utf-8')).toBe('scratch\n');
    assertCheckpointIntact(filePath, savedBytes, env);
  });

  for (const [label, makeOverride] of [
    ['GSTACK_STATE_ROOT', (dir: string) => ({ GSTACK_STATE_ROOT: dir })],
    ['GSTACK_STATE_DIR', (dir: string) => ({ GSTACK_STATE_DIR: dir })],
    [
      'CLAUDE_PLUGIN_DATA',
      (dir: string) => ({ CLAUDE_PLUGIN_DATA: dir, CLAUDE_PLUGIN_ROOT: '/plugins/gstack' }),
    ],
  ] as const) {
    test(`nested ${label} inside .gstack/ refuses (exit 2) before any mutation`, () => {
      const nestedRoot = path.join(proj, '.gstack', 'relocated');
      const env = makeOverride(nestedRoot);
      const { filePath, savedBytes } = saveAndVerifyCheckpoint(env);

      const r = runUninstall(['--force'], { env });
      expect(r.status, r.stderr).toBe(2);
      expect(r.stderr).toContain(`refusing to delete ${path.join(proj, '.gstack')}`);
      expect(r.stderr).toContain(nestedRoot);
      expect(r.stderr).toContain(label);
      expect(r.stderr).toMatch(/^fix: .*--keep-state.*relocate/m);
      assertNoMutations();
      assertCheckpointIntact(filePath, savedBytes, env);
    });
  }

  test('symlinked parent path (like /var -> /private/var) still catches nested GSTACK_HOME inside .gstack/', () => {
    const aliasParent = path.join(tmp, 'alias-parent');
    fs.symlinkSync(tmp, aliasParent);
    const aliasedNested = path.join(aliasParent, 'proj', '.gstack', 'personal');
    const env = { GSTACK_HOME: aliasedNested };
    const { filePath, savedBytes } = saveAndVerifyCheckpoint(env);

    const r = runUninstall(['--force'], { env, cwd: proj });
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toContain(aliasedNested);
    assertNoMutations();
    assertCheckpointIntact(filePath, savedBytes, env);
  });

  test('unlinking a symlinked .gstack-worktrees or .gstack pointing to external GSTACK_HOME does not misfire and keeps state', () => {
    const externalRoot = path.join(tmp, 'external-symlink-target');
    const env = { GSTACK_HOME: externalRoot };
    const { filePath, savedBytes } = saveAndVerifyCheckpoint(env);

    fs.rmSync(path.join(proj, '.gstack'), { recursive: true, force: true });
    fs.symlinkSync(externalRoot, path.join(proj, '.gstack'));
    fs.symlinkSync(externalRoot, path.join(proj, '.gstack-worktrees'));

    const r = runUninstall(['--force'], { env });
    expect(r.status, r.stderr).toBe(0);
    expect(() => fs.lstatSync(path.join(proj, '.gstack'))).toThrow();
    expect(() => fs.lstatSync(path.join(proj, '.gstack-worktrees'))).toThrow();
    expect(fs.existsSync(install)).toBe(false);
    assertCheckpointIntact(filePath, savedBytes, env);
  });

  test('real .gstack-worktrees/ containing nested GSTACK_HOME refuses (exit 2) even with --force-worktrees', () => {
    const nestedInWt = path.join(proj, '.gstack-worktrees', 'personal');
    const env = { GSTACK_HOME: nestedInWt };
    const { filePath, savedBytes } = saveAndVerifyCheckpoint(env);

    const r = runUninstall(['--force', '--force-worktrees'], { env });
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${path.join(proj, '.gstack-worktrees')}`);
    expect(r.stderr).toContain(nestedInWt);
    assertNoMutations();
    assertCheckpointIntact(filePath, savedBytes, env);
  });

  test('GSTACK_HOME pointing through a symlink inside .gstack/ refuses (exit 2) so the link is not broken', () => {
    const externalTarget = path.join(tmp, 'external-backing');
    fs.mkdirSync(externalTarget, { recursive: true });
    const nestedLink = path.join(proj, '.gstack', 'personal');
    fs.symlinkSync(externalTarget, nestedLink);

    const env = { GSTACK_HOME: nestedLink };
    const { filePath, savedBytes } = saveAndVerifyCheckpoint(env);

    const r = runUninstall(['--force'], { env });
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${path.join(proj, '.gstack')}`);
    expect(r.stderr).toContain(nestedLink);
    assertNoMutations();
    expect(fs.lstatSync(nestedLink).isSymbolicLink()).toBe(true);
    assertCheckpointIntact(filePath, savedBytes, env);
  });

  test('nested GSTACK_HOME created while the interactive prompt waits refuses (exit 2) before deleting anything', async () => {
    const nestedRoot = path.join(proj, '.gstack', 'personal');
    const env = { GSTACK_HOME: nestedRoot };
    let saved: { filePath: string; savedBytes: Buffer } | null = null;

    const child = spawn('bash', [UNINSTALL], {
      cwd: proj,
      timeout: 30_000,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: makeEnv(env),
    });
    let stdout = '';
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.on('data', (d) => {
      stdout += d;
      if (stdout.includes('Continue? [y/N]') && !child.stdin.writableEnded) {
        saved = saveAndVerifyCheckpoint(env);
        child.stdin.end('y\n');
      }
    });
    const status = await new Promise<number | null>((resolve) => child.on('close', resolve));
    expect(status, stderr).toBe(2);
    expect(stderr).toContain(`refusing to delete ${path.join(proj, '.gstack')}`);
    expect(stderr).toContain(nestedRoot);
    expect(stderr).toContain('nothing was removed');
    assertNoMutations();
    expect(saved).not.toBeNull();
    assertCheckpointIntact(saved!.filePath, saved!.savedBytes, env);
  });

  test('~/.gstack compatibility symlink pointing to nested GSTACK_HOME inside .gstack/ still refuses (exit 2) before any mutation', () => {
    const nestedRoot = path.join(proj, '.gstack', 'personal');
    const env = { GSTACK_HOME: nestedRoot };
    const { filePath, savedBytes } = saveAndVerifyCheckpoint(env);

    fs.rmSync(defaultState, { recursive: true, force: true });
    fs.symlinkSync(nestedRoot, defaultState);

    const r = runUninstall(['--force'], { env });
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${path.join(proj, '.gstack')}`);
    expect(r.stderr).toContain(nestedRoot);
    expect(r.stderr).toContain('GSTACK_HOME');
    expect(r.stderr).toMatch(/^fix: .*--keep-state.*relocate/m);
    expect(fs.lstatSync(defaultState).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(reviewLink).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(install, 'SKILL.md'))).toBe(true);
    assertCheckpointIntact(filePath, savedBytes, env);
  });

  test('~/.gstack compatibility symlink pointing to external GSTACK_HOME unlinks ~/.gstack only and keeps external checkpoints', () => {
    const externalRoot = path.join(tmp, 'external-compat');
    const env = { GSTACK_HOME: externalRoot };
    const { filePath, savedBytes } = saveAndVerifyCheckpoint(env);

    fs.rmSync(defaultState, { recursive: true, force: true });
    fs.symlinkSync(externalRoot, defaultState);

    const r = runUninstall(['--force'], { env });
    expect(r.status, r.stderr).toBe(0);
    expect(() => fs.lstatSync(defaultState)).toThrow();
    expect(fs.existsSync(path.join(proj, '.gstack'))).toBe(false);
    expect(r.stderr).toContain(`left in place: ${externalRoot}`);
    assertCheckpointIntact(filePath, savedBytes, env);
  });

  test('chained symlink GSTACK_HOME -> .gstack/personal where .gstack -> external volume refuses (exit 2) so GSTACK_HOME does not dangle', () => {
    const volumeState = path.join(tmp, 'volume-state');
    fs.mkdirSync(path.join(volumeState, 'personal'), { recursive: true });
    fs.rmSync(path.join(proj, '.gstack'), { recursive: true, force: true });
    fs.symlinkSync(volumeState, path.join(proj, '.gstack'));

    const homeStateLink = path.join(home, 'state');
    fs.symlinkSync(path.join(proj, '.gstack', 'personal'), homeStateLink);

    const env = { GSTACK_HOME: homeStateLink };
    const { filePath, savedBytes } = saveAndVerifyCheckpoint(env);

    const r = runUninstall(['--force'], { env });
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${path.join(proj, '.gstack')}`);
    expect(r.stderr).toContain(homeStateLink);
    expect(fs.lstatSync(path.join(proj, '.gstack')).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(homeStateLink).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(reviewLink).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(install, 'SKILL.md'))).toBe(true);
    assertCheckpointIntact(filePath, savedBytes, env);
  });
});

describe.skipIf(process.platform === 'win32')('gstack-uninstall — surviving registered profile protection & registry lock safety', () => {
  let tmp: string;
  let home: string;
  let state: string;
  let sharedCheckout: string;

  const writeRegistry = (rows: string[][], dir = state) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'installs.tsv'), rows.map(r => r.join('\t')).join('\n') + (rows.length ? '\n' : ''), { mode: 0o600 });
  };

  const readRegistry = (dir = state): string[][] => {
    const file = path.join(dir, 'installs.tsv');
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').filter(l => l && !l.startsWith('#')).map(l => l.split('\t'));
  };

  const makeMockCheckout = (dest: string) => {
    fs.mkdirSync(path.join(dest, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(dest, 'browse', 'dist'), { recursive: true });
    fs.mkdirSync(path.join(dest, 'review'), { recursive: true });
    fs.writeFileSync(path.join(dest, 'VERSION'), '1.0.0\n');
    fs.writeFileSync(path.join(dest, 'setup'), '#!/usr/bin/env bash\n');
    fs.writeFileSync(path.join(dest, 'SKILL.md'), '<!-- AUTO-GENERATED from SKILL.md.tmpl -->\n<!-- Regenerate: bun run gen:skill-docs -->\n');
    fs.writeFileSync(path.join(dest, 'review', 'SKILL.md'), '<!-- AUTO-GENERATED from SKILL.md.tmpl -->\n<!-- Regenerate: bun run gen:skill-docs -->\n');
    for (const f of ['gstack-uninstall', 'gstack-state-root.sh', 'gstack-skill-name.sh', 'gstack-install-registry.sh', 'gstack-path-spelling.sh', 'gstack-lock.sh', 'gstack-relink', 'gstack-harness-ledger.sh']) {
      fs.copyFileSync(path.join(ROOT, 'bin', f), path.join(dest, 'bin', f));
      fs.chmodSync(path.join(dest, 'bin', f), 0o755);
    }
  };

  const makeCodexProfile = (profileDir: string, checkout: string, opts: { copied?: boolean; renderDir?: string } = {}) => {
    const skills = path.join(profileDir, 'skills');
    const root = path.join(skills, 'gstack');
    const review = path.join(skills, 'gstack-review');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(review, { recursive: true });
    fs.writeFileSync(path.join(root, 'SKILL.md'), '<!-- AUTO-GENERATED from SKILL.md.tmpl -->\n<!-- Regenerate: bun run gen:skill-docs -->\n');
    fs.writeFileSync(path.join(root, '.source-path'), checkout + '\n');
    if (opts.copied) {
      fs.writeFileSync(path.join(review, 'SKILL.md'), '<!-- AUTO-GENERATED from SKILL.md.tmpl -->\n<!-- Regenerate: bun run gen:skill-docs -->\n');
    } else {
      fs.symlinkSync(path.join(checkout, 'bin'), path.join(root, 'bin'));
      fs.symlinkSync(path.join(opts.renderDir ?? path.join(checkout, 'review'), 'SKILL.md'), path.join(review, 'SKILL.md'));
    }
    return { skills, root };
  };

  const runUninst = (scriptPath: string, args: string[], opts: { env?: Record<string, string | undefined>; cwd?: string; input?: string } = {}) => {
    const env: Record<string, string> = { ...process.env as Record<string, string>, HOME: home, GSTACK_STATE_ROOT: state };
    delete env.GSTACK_HOME;
    delete env.GSTACK_STATE_DIR;
    delete env.CLAUDE_PLUGIN_DATA;
    delete env.CODEX_HOME;
    for (const [k, v] of Object.entries(opts.env ?? {})) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    return spawnSync('bash', [scriptPath, ...args], {
      cwd: opts.cwd ?? home,
      env,
      input: opts.input,
      encoding: 'utf8',
      timeout: 30_000,
    });
  };

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-uninst-surv-')));
    home = path.join(tmp, 'home');
    state = path.join(home, '.gstack');
    sharedCheckout = path.join(home, '.claude', 'skills', 'gstack');
    fs.mkdirSync(home, { recursive: true });
    makeMockCheckout(sharedCheckout);
    fs.symlinkSync('gstack/review', path.join(home, '.claude', 'skills', 'review'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  for (const mode of ['--force', 'interactive'] as const) {
    test(`shared checkout with surviving custom Codex profile refuses (exit 2) before mutating anything (${mode})`, () => {
      const custom = path.join(tmp, 'custom-codex');
      const { skills, root } = makeCodexProfile(custom, sharedCheckout);
      writeRegistry([
        ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
        ['codex', 'global', '-', skills, root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ]);
      const r = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), mode === '--force' ? ['--force', '--keep-state'] : ['--keep-state'], {
        input: mode === 'interactive' ? 'y\n' : undefined,
      });
      expect(r.status, r.stderr).toBe(2);
      expect(r.stderr).toContain(`refusing to delete ${sharedCheckout}`);
      expect(r.stderr).toContain(skills);
      expect(r.stderr).toContain(`CODEX_HOME=${custom}`);
      expect(fs.existsSync(path.join(sharedCheckout, 'SKILL.md'))).toBe(true);
      expect(fs.lstatSync(path.join(home, '.claude/skills/review')).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(path.join(root, 'bin', 'gstack-uninstall'))).toBe(true);
    });
  }

  test('copied surviving profile (.source-path only, no symlinks) still refuses (exit 2)', () => {
    const custom = path.join(tmp, 'copied-codex');
    const { skills, root } = makeCodexProfile(custom, sharedCheckout, { copied: true });
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', skills, root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    const r = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toContain('.source-path points into');
    expect(fs.existsSync(sharedCheckout)).toBe(true);
  });

  test('selecting the custom CODEX_HOME profile uninstalls cleanly and reconciles installs.tsv even after deleting its own checkout', () => {
    const custom = path.join(tmp, 'custom-codex');
    const { skills, root } = makeCodexProfile(custom, sharedCheckout);
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', skills, root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    const r = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state'], {
      env: { CODEX_HOME: custom },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(sharedCheckout)).toBe(false);
    expect(fs.existsSync(root)).toBe(false);
    expect(readRegistry()).toEqual([]);
  });

  test('dual default + custom profiles refuse without deadlocking CODEX_HOME switch, multi-survivor move lists all profiles, and _pick_move_dest skips existing ~/gstack', () => {
    const defProfile = path.join(home, '.codex');
    const custom1 = path.join(tmp, 'custom-1');
    const custom2 = path.join(tmp, 'custom-2');
    const d = makeCodexProfile(defProfile, sharedCheckout);
    const c1 = makeCodexProfile(custom1, sharedCheckout);
    const c2 = makeCodexProfile(custom2, sharedCheckout);
    fs.mkdirSync(path.join(home, 'gstack'), { recursive: true });
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', d.skills, d.root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', c1.skills, c1.root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', c2.skills, c2.root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    const r = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).not.toContain('to uninstall that Codex profile too');
    expect(r.stderr).toContain(`mv ${sharedCheckout} ${path.join(home, 'gstack-src')}`);
    expect(r.stderr).toContain(`CODEX_HOME=${custom1}`);
    expect(r.stderr).toContain(`CODEX_HOME=${custom2}`);
    expect(fs.existsSync(sharedCheckout)).toBe(true);
  });

  test('positive control: an independent surviving Codex profile backed by a different checkout does not block uninstall and stays registered', () => {
    const otherCheckout = path.join(tmp, 'other-gstack');
    makeMockCheckout(otherCheckout);
    const custom = path.join(tmp, 'indep-codex');
    const { skills, root } = makeCodexProfile(custom, otherCheckout);
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', skills, root, otherCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    const r = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(sharedCheckout)).toBe(false);
    expect(fs.existsSync(root)).toBe(true);
    expect(readRegistry().map(row => row[3])).toEqual([skills]);
  });

  test('surviving profile depending on ~/.gstack render (or symlinked ~/.gstack) refuses plain uninstall and succeeds with --keep-state', () => {
    const extCheckout = path.join(tmp, 'ext-gstack');
    makeMockCheckout(extCheckout);
    const volState = path.join(tmp, 'vol-state');
    const renderDir = path.join(volState, 'render/installs/codex-123');
    fs.mkdirSync(renderDir, { recursive: true });
    fs.writeFileSync(path.join(renderDir, 'SKILL.md'), '<!-- AUTO-GENERATED from SKILL.md.tmpl -->\n');
    fs.symlinkSync(volState, state);

    const custom = path.join(tmp, 'state-dep-codex');
    const { skills, root } = makeCodexProfile(custom, extCheckout, { renderDir: path.join(state, 'render/installs/codex-123') });
    writeRegistry([
      ['codex', 'global', '-', skills, root, extCheckout, '1.0.0', 'true', path.join(state, 'render/installs/codex-123'), '2026-01-01T00:00:00Z'],
    ], volState);

    const refused = runUninst(path.join(extCheckout, 'bin/gstack-uninstall'), ['--force'], { env: { GSTACK_STATE_ROOT: undefined } });
    expect(refused.status, refused.stderr).toBe(2);
    expect(refused.stderr).toContain(`refusing to delete ${state}`);
    expect(refused.stderr).toContain('--keep-state');
    expect(fs.lstatSync(state).isSymbolicLink()).toBe(true);

    const kept = runUninst(path.join(extCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state'], { env: { GSTACK_STATE_ROOT: undefined } });
    expect(kept.status, kept.stderr).toBe(0);
    expect(fs.lstatSync(state).isSymbolicLink()).toBe(true);
  });

  test('checks default ~/.gstack/installs.tsv even when GSTACK_HOME points elsewhere, and refuses deleting a clean worktree a survivor depends on', () => {
    const altState = path.join(tmp, 'alt-state');
    fs.mkdirSync(altState, { recursive: true });
    const repo = path.join(tmp, 'proj-repo');
    fs.mkdirSync(repo, { recursive: true });
    const gitEnv = {
      ...process.env as Record<string, string>,
      HOME: home,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_CONFIG_NOSYSTEM: '1',
    };
    const git = (args: string[], cwd = repo) => spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', timeout: 30_000 });
    expect(git(['init', '-q', '-b', 'main']).status).toBe(0);
    fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
    expect(git(['add', 'README.md']).status).toBe(0);
    expect(git(['commit', '-q', '-m', 'init']).status).toBe(0);
    const wtDir = path.join(repo, '.gstack-worktrees', 'lane-1');
    fs.mkdirSync(path.dirname(wtDir), { recursive: true });
    expect(git(['worktree', 'add', '-q', '-b', 'lane-1', wtDir]).status).toBe(0);
    makeMockCheckout(wtDir);
    expect(git(['add', '.'], wtDir).status).toBe(0);
    expect(git(['commit', '-q', '-m', 'gstack'], wtDir).status).toBe(0);

    const custom = path.join(tmp, 'wt-codex');
    const { skills, root } = makeCodexProfile(custom, wtDir);
    // Registered in default ~/.gstack/installs.tsv while GSTACK_HOME points to altState.
    writeRegistry([
      ['codex', 'global', '-', skills, root, wtDir, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ], state);

    const r = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force'], {
      cwd: repo,
      env: { GSTACK_STATE_ROOT: undefined, GSTACK_HOME: altState },
    });
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${wtDir}`);
    expect(r.stderr).not.toContain(`refusing to delete ${path.join(repo, '.gstack-worktrees')}:`);
    expect(r.stderr).toContain(`CODEX_HOME=${custom}`);
    expect(fs.existsSync(wtDir)).toBe(true);
  });

  test('glob metacharacters in a surviving profile path are not expanded against cwd during lexical dependency check', () => {
    const extCheckout = path.join(tmp, 'ext-gstack');
    makeMockCheckout(extCheckout);
    const cwdDir = path.join(tmp, 'cwd');
    fs.mkdirSync(path.join(cwdDir, 'gstack1'), { recursive: true });
    // Symlink ~/.gstack -> volState so only lexical _logical_norm (not _real) catches ~/.gstack/gstack[1].
    const volState = path.join(tmp, 'vol-state');
    fs.mkdirSync(path.join(volState, 'gstack[1]'), { recursive: true });
    fs.symlinkSync(volState, state);
    const stateSub = path.join(state, 'gstack[1]');
    writeRegistry([
      ['codex', 'global', '-', path.join(tmp, 'c', 'skills'), stateSub, extCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ], volState);

    const r = runUninst(path.join(extCheckout, 'bin/gstack-uninstall'), ['--force'], { cwd: cwdDir, env: { GSTACK_STATE_ROOT: undefined } });
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${state}`);
    expect(fs.lstatSync(state).isSymbolicLink()).toBe(true);
  });

  test.skipIf(!canRevokeReads())('unreadable installs.tsv refuses before mutation and preserves installs.tsv', () => {
    const custom = path.join(tmp, 'unreadable-codex');
    const { skills, root } = makeCodexProfile(custom, sharedCheckout);
    writeRegistry([
      ['codex', 'global', '-', skills, root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    const regFile = path.join(state, 'installs.tsv');
    const before = fs.readFileSync(regFile, 'utf8');
    fs.chmodSync(regFile, 0o000);
    try {
      const r = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
      expect(r.status, r.stderr).toBe(2);
      expect(r.stderr).toContain('cannot read install registry');
      expect(fs.existsSync(sharedCheckout)).toBe(true);
    } finally {
      fs.chmodSync(regFile, 0o600);
    }
    expect(fs.readFileSync(regFile, 'utf8')).toBe(before);
  });

  test('surviving Codex profile registered while interactive prompt waits refuses before deleting anything', async () => {
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    const env: Record<string, string> = { ...process.env as Record<string, string>, HOME: home, GSTACK_STATE_ROOT: state };
    delete env.GSTACK_HOME; delete env.GSTACK_STATE_DIR; delete env.CLAUDE_PLUGIN_DATA; delete env.CODEX_HOME;

    const child = spawn('bash', [path.join(sharedCheckout, 'bin/gstack-uninstall'), '--keep-state'], { cwd: home, env });
    let stdout = '';
    let stderr = '';
    let answered = false;
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.stdout.on('data', d => {
      stdout += d.toString();
      if (!answered && stdout.includes('Continue?')) {
        answered = true;
        const late = path.join(tmp, 'late-codex');
        const { skills, root } = makeCodexProfile(late, sharedCheckout);
        writeRegistry([
          ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
          ['codex', 'global', '-', skills, root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
        ]);
        child.stdin.end('y\n');
      }
    });
    const code = await new Promise<number | null>(res => child.on('close', res));
    expect(code, stderr).toBe(2);
    expect(stderr).toContain('nothing was removed');
    expect(fs.existsSync(path.join(sharedCheckout, 'SKILL.md'))).toBe(true);
  });

  test('serializes --force removal with the registry lock so a concurrent setup registration causes refusal before deletion', async () => {
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    const late = path.join(tmp, 'concurrent-codex');
    const { skills, root } = makeCodexProfile(late, sharedCheckout);
    const lockDir = path.join(state, 'installs.tsv.lock');
    const releaseFifo = path.join(tmp, 'release.fifo');
    const signaledFile = path.join(tmp, 'lock-signaled');
    const nextReg = path.join(state, 'installs.tsv.next');
    expect(spawnSync('mkfifo', [releaseFifo], { encoding: 'utf8', timeout: 10_000 }).status).toBe(0);
    const realSleep = spawnSync('bash', ['-c', 'command -v sleep'], { encoding: 'utf8', timeout: 10_000 }).stdout.trim();
    expect(realSleep.length).toBeGreaterThan(0);

    const fakeBin = path.join(tmp, 'fake-sleep-bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(
      path.join(fakeBin, 'sleep'),
      `#!/usr/bin/env bash
if [ ! -e "${signaledFile}" ]; then : > "${signaledFile}"; printf 'go\n' > "${releaseFifo}"; fi
exec "${realSleep}" "$@"
`,
      { mode: 0o755 },
    );

    fs.writeFileSync(nextReg, [
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'].join('\t'),
      ['codex', 'global', '-', skills, root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'].join('\t'),
    ].join('\n') + '\n', { mode: 0o600 });

    // Deterministic FIFO handshake: holder takes the lock, announces READY on stdout,
    // blocks on releaseFifo until uninstall hits the lock contention loop, then publishes
    // installs.tsv atomically BEFORE releasing the lock and exiting.
    const holder = spawn('bash', [
      '-c',
      `mkdir -p "${lockDir}" && echo $$ > "${lockDir}/pid" && echo READY && read -r _ < "${releaseFifo}" && mv -f "${nextReg}" "${path.join(state, 'installs.tsv')}" && rm -rf "${lockDir}"`,
    ]);
    const holderDone = new Promise<number | null>(res => holder.on('close', res));
    await new Promise<void>((resolve, reject) => {
      let out = '';
      holder.stdout.on('data', d => {
        out += d.toString();
        if (out.includes('READY')) resolve();
      });
      holder.on('close', code => { if (!out.includes('READY')) reject(new Error(`holder exited early: ${code}`)); });
    });

    const env: Record<string, string> = {
      ...process.env as Record<string, string>,
      HOME: home,
      GSTACK_STATE_ROOT: state,
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
    };
    delete env.GSTACK_HOME; delete env.GSTACK_STATE_DIR; delete env.CLAUDE_PLUGIN_DATA; delete env.CODEX_HOME;
    const uninst = spawn('bash', [path.join(sharedCheckout, 'bin/gstack-uninstall'), '--force', '--keep-state'], { cwd: home, env });
    const uninstDone = new Promise<number | null>(res => uninst.on('close', res));
    let stderr = '';
    uninst.stderr.on('data', d => { stderr += d.toString(); });

    expect(await holderDone).toBe(0);
    const code = await uninstDone;
    expect(code, stderr).toBe(2);
    expect(stderr).toContain('changed before removal started');
    expect(stderr).toContain(`refusing to delete ${sharedCheckout}`);
    expect(fs.existsSync(path.join(sharedCheckout, 'SKILL.md'))).toBe(true);
  });

  test('openclaw harness unregister inside the registry lock window completes immediately and cleans up under default and split GSTACK_HOME', () => {
    const makeOpenclaw = (targetState: string, checkout: string, name: string) => {
      const ocDest = path.join(tmp, name, 'skills');
      const ocFile = path.join(ocDest, 'gstack', 'SKILL.md');
      fs.mkdirSync(path.dirname(ocFile), { recursive: true });
      const body = `hello ${name}\n`;
      fs.writeFileSync(ocFile, body);
      const sha = crypto.createHash('sha256').update(body).digest('hex');
      fs.mkdirSync(path.join(targetState, 'harness'), { recursive: true });
      fs.writeFileSync(
        path.join(targetState, 'harness', `${name}.ledger`),
        ['meta\ttarget\topenclaw', `meta\tdest\t${ocDest}`, `file\t${sha}\t${ocFile}`, `dir\t-\t${path.join(ocDest, 'gstack')}`].join('\n') + '\n',
      );
      return { ocDest, ocFile, ledger: path.join(targetState, 'harness', `${name}.ledger`) };
    };

    // 1. Same-root harness unregister completes immediately without lock self-block.
    const extCheckout = path.join(tmp, 'ext-gstack');
    makeMockCheckout(extCheckout);
    const oc1 = makeOpenclaw(state, extCheckout, 'openclaw-same');
    writeRegistry([['openclaw', 'global', '-', oc1.ocDest, extCheckout, extCheckout, '1.0.0', '-', '-', '2026-01-01T00:00:00Z']], state);
    const t0 = Date.now();
    const r1 = runUninst(path.join(extCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    // gstack-timing-ok: detects 10s non-reentrant registry lock self-block regression
    expect(Date.now() - t0).toBeLessThan(8_000);
    expect(r1.status, r1.stderr).toBe(0);
    expect(r1.stderr).not.toContain('locked by another setup');
    expect(fs.existsSync(oc1.ocFile)).toBe(false);
    expect(fs.existsSync(oc1.ledger)).toBe(false);
    expect(readRegistry(state)).toEqual([]);

    // 2. Split state-root (GSTACK_HOME != ~/.gstack) also unregisters harnesses under ~/.gstack before deleting checkout.
    makeMockCheckout(sharedCheckout);
    const altState = path.join(tmp, 'alt-state');
    fs.mkdirSync(altState, { recursive: true });
    const oc2 = makeOpenclaw(state, sharedCheckout, 'openclaw-split');
    writeRegistry([['openclaw', 'global', '-', oc2.ocDest, sharedCheckout, sharedCheckout, '1.0.0', '-', '-', '2026-01-01T00:00:00Z']], state);
    const r2 = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state'], {
      env: { GSTACK_STATE_ROOT: undefined, GSTACK_HOME: altState },
    });
    expect(r2.status, r2.stderr).toBe(0);
    expect(r2.stderr).not.toContain('locked by another setup');
    expect(fs.existsSync(oc2.ocFile)).toBe(false);
    expect(fs.existsSync(oc2.ledger)).toBe(false);
    expect(readRegistry(state)).toEqual([]);
  });

  test('mixed checkout + state_dir recovery only re-registers checkout dependents and never hijacks independent profiles', () => {
    const otherCheckout = path.join(tmp, 'other-gstack');
    makeMockCheckout(otherCheckout);
    const renderDir = path.join(state, 'render/installs/codex-other');
    fs.mkdirSync(renderDir, { recursive: true });
    fs.writeFileSync(path.join(renderDir, 'SKILL.md'), '<!-- AUTO-GENERATED from SKILL.md.tmpl -->\n');
    const profA = path.join(tmp, 'codex-a');
    const profB = path.join(tmp, 'codex-b');
    const a = makeCodexProfile(profA, sharedCheckout);
    const b = makeCodexProfile(profB, otherCheckout, { renderDir });
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', a.skills, a.root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', b.skills, b.root, otherCheckout, '1.0.0', 'true', renderDir, '2026-01-01T00:00:00Z'],
    ]);
    const r = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force']);
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toContain(`CODEX_HOME=${profA}`);
    expect(r.stderr).not.toContain(`CODEX_HOME=${profB}`);
    expect(r.stderr).toContain('--keep-state');
  });

  test('skipped active Codex root (containing user files) never emits a self-deadlocking CODEX_HOME rerun hint', () => {
    const defProfile = path.join(home, '.codex');
    const d = makeCodexProfile(defProfile, sharedCheckout);
    fs.writeFileSync(path.join(d.root, 'notes.md'), 'my personal notes\n');
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', d.skills, d.root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    const r = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).not.toContain('to uninstall that Codex profile too');
    expect(r.stderr).toContain('non-gstack files');
  });

  test('symlinked surviving install_root still detects inner symlinks and .source-path into shared checkout', () => {
    const backedRoot = path.join(tmp, 'dotfiles-codex-root');
    fs.mkdirSync(backedRoot, { recursive: true });
    fs.writeFileSync(path.join(backedRoot, 'SKILL.md'), '<!-- AUTO-GENERATED from SKILL.md.tmpl -->\n');
    fs.writeFileSync(path.join(backedRoot, '.source-path'), sharedCheckout + '\n');
    fs.symlinkSync(path.join(sharedCheckout, 'bin'), path.join(backedRoot, 'bin'));
    const customSkills = path.join(tmp, 'symlinked-codex', 'skills');
    fs.mkdirSync(customSkills, { recursive: true });
    const linkRoot = path.join(customSkills, 'gstack');
    fs.symlinkSync(backedRoot, linkRoot, 'dir');
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', customSkills, linkRoot, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    const r = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${sharedCheckout}`);
    expect(fs.existsSync(sharedCheckout)).toBe(true);
  });

  test('symlinked checkout refuses survivor traversing the link, allows direct-target survivor, and handles scope=project survivor', () => {
    const realCheckout = path.join(tmp, 'real-gstack');
    makeMockCheckout(realCheckout);
    fs.rmSync(sharedCheckout, { recursive: true, force: true });
    fs.symlinkSync(realCheckout, sharedCheckout, 'dir');

    // Survivor pointing directly to realCheckout is NOT broken by unlinking ~/.claude/skills/gstack.
    const directProf = path.join(tmp, 'direct-codex');
    const dirP = makeCodexProfile(directProf, realCheckout);
    writeRegistry([['codex', 'global', '-', dirP.skills, dirP.root, realCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z']]);
    const okDirect = runUninst(path.join(realCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(okDirect.status, okDirect.stderr).toBe(0);
    expect(() => fs.lstatSync(sharedCheckout)).toThrow();
    expect(fs.existsSync(realCheckout)).toBe(true);

    // Recreate symlink; survivor traversing ~/.claude/skills/gstack refuses.
    fs.symlinkSync(realCheckout, sharedCheckout, 'dir');
    const viaProf = path.join(tmp, 'via-codex');
    const viaP = makeCodexProfile(viaProf, sharedCheckout);
    writeRegistry([['codex', 'global', '-', viaP.skills, viaP.root, realCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z']]);
    const refVia = runUninst(path.join(realCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(refVia.status, refVia.stderr).toBe(2);
    expect(refVia.stderr).toContain('re-register surviving installs against the real checkout');

    // Surviving scope=project install referencing real dir checkout refuses with project-safe move advice.
    fs.unlinkSync(sharedCheckout);
    makeMockCheckout(sharedCheckout);
    const projAgents = path.join(tmp, 'some-proj', '.agents', 'skills');
    const projP = makeCodexProfile(path.join(tmp, 'some-proj', '.agents'), sharedCheckout);
    writeRegistry([['codex', 'project', path.join(tmp, 'some-proj'), projAgents, projP.root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z']]);
    const refProj = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(refProj.status, refProj.stderr).toBe(2);
    expect(refProj.stderr).toContain('re-register each surviving install');
  });

  test.skipIf(!canRevokeReads() || !canRevokeWrites())('fails closed on 0400 state dir, 0600 ancestor dir, and unwritable 0500 lock dir', () => {
    const custom = path.join(tmp, 'perm-codex');
    const { skills, root } = makeCodexProfile(custom, sharedCheckout);
    writeRegistry([['codex', 'global', '-', skills, root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z']]);

    // 0400 state dir refuses before mutation.
    fs.chmodSync(state, 0o400);
    try {
      const r0400 = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
      expect(r0400.status, r0400.stderr).toBe(2);
      expect(fs.existsSync(sharedCheckout)).toBe(true);
    } finally {
      fs.chmodSync(state, 0o700);
    }

    // Unsearchable 0600 ancestor directory above GSTACK_STATE_ROOT refuses before deleting sharedCheckout (even with default ~/.gstack absent).
    fs.rmSync(state, { recursive: true, force: true });
    const lockedParent = path.join(tmp, 'locked-parent');
    const nestedState = path.join(lockedParent, 'state');
    writeRegistry([['codex', 'global', '-', skills, root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z']], nestedState);
    fs.chmodSync(lockedParent, 0o600);
    try {
      const rAnc = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state'], {
        env: { GSTACK_STATE_ROOT: nestedState },
      });
      expect(rAnc.status, rAnc.stderr).toBe(2);
      expect(fs.existsSync(sharedCheckout)).toBe(true);
    } finally {
      fs.chmodSync(lockedParent, 0o700);
    }

    // Unwritable 0500 state dir with readable installs.tsv refuses at lock acquisition with cannot write diagnostic.
    writeRegistry([['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z']]);
    fs.chmodSync(state, 0o500);
    try {
      const r0500 = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
      expect(r0500.status, r0500.stderr).toBe(2);
      expect(r0500.stderr).toContain('cannot write');
      expect(r0500.stderr).toContain('could not lock install registry');
      expect(r0500.stderr).toContain('re-run gstack-uninstall --keep-state');
      expect(fs.existsSync(sharedCheckout)).toBe(true);
    } finally {
      fs.chmodSync(state, 0o700);
    }
  });

  test('fails closed on missing registry helper, dangling symlinked state root, and dangling installs.tsv', () => {
    const custom = path.join(tmp, 'dangling-codex');
    const { skills, root } = makeCodexProfile(custom, sharedCheckout);
    writeRegistry([['codex', 'global', '-', skills, root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z']]);

    // Missing gstack-install-registry.sh while installs.tsv exists fails closed (runs regardless of fs permission caps).
    const helperCopy = path.join(sharedCheckout, 'bin/gstack-install-registry.sh');
    const savedHelper = fs.readFileSync(helperCopy);
    fs.unlinkSync(helperCopy);
    try {
      const rMissing = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
      expect(rMissing.status, rMissing.stderr).toBe(2);
      expect(rMissing.stderr).toContain('cannot load gstack-install-registry.sh');
      expect(fs.existsSync(sharedCheckout)).toBe(true);
    } finally {
      fs.writeFileSync(helperCopy, savedHelper, { mode: 0o755 });
    }

    // Dangling symlinked state root fails closed and protects sharedCheckout (with default ~/.gstack absent).
    fs.rmSync(state, { recursive: true, force: true });
    const danglingState = path.join(tmp, 'dangling-state');
    fs.symlinkSync(path.join(tmp, 'unmounted-volume'), danglingState, 'dir');
    const rDangState = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state'], {
      env: { GSTACK_STATE_ROOT: danglingState },
    });
    expect(rDangState.status, rDangState.stderr).toBe(2);
    expect(fs.existsSync(sharedCheckout)).toBe(true);

    // Dangling installs.tsv inside an otherwise valid state dir fails closed.
    const stateBadTsv = path.join(tmp, 'state-bad-tsv');
    fs.mkdirSync(stateBadTsv, { recursive: true });
    fs.symlinkSync(path.join(tmp, 'missing-installs.tsv'), path.join(stateBadTsv, 'installs.tsv'));
    const rDangTsv = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state'], {
      env: { GSTACK_STATE_ROOT: stateBadTsv },
    });
    expect(rDangTsv.status, rDangTsv.stderr).toBe(2);
    expect(fs.existsSync(sharedCheckout)).toBe(true);
  });

  test('symlinked per-skill directory with inner render link into ~/.gstack refuses plain uninstall', () => {
    const extCheckout = path.join(tmp, 'ext-gstack-b1');
    makeMockCheckout(extCheckout);
    const renderDir = path.join(state, 'render/installs/codex-sym-skill');
    fs.mkdirSync(renderDir, { recursive: true });
    fs.writeFileSync(path.join(renderDir, 'SKILL.md'), '<!-- AUTO-GENERATED from SKILL.md.tmpl -->\n');

    const dotfilesSkill = path.join(tmp, 'dotfiles', 'gstack-review');
    fs.mkdirSync(dotfilesSkill, { recursive: true });
    fs.symlinkSync(path.join(renderDir, 'SKILL.md'), path.join(dotfilesSkill, 'SKILL.md'));

    const custom = path.join(tmp, 'sym-skill-codex');
    const skills = path.join(custom, 'skills');
    const root = path.join(skills, 'gstack');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'SKILL.md'), '<!-- AUTO-GENERATED from SKILL.md.tmpl -->\n');
    fs.writeFileSync(path.join(root, '.source-path'), extCheckout + '\n');
    // Per-skill directory itself is a symlink into dotfiles/, whose inner SKILL.md links into ~/.gstack/render/...
    fs.symlinkSync(dotfilesSkill, path.join(skills, 'gstack-review'), 'dir');

    writeRegistry([
      ['codex', 'global', '-', skills, root, extCheckout, '1.0.0', 'true', renderDir, '2026-01-01T00:00:00Z'],
    ], state);

    const r = runUninst(path.join(extCheckout, 'bin/gstack-uninstall'), ['--force'], { env: { GSTACK_STATE_ROOT: undefined } });
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toContain(`refusing to delete ${state}`);
    expect(fs.existsSync(path.join(renderDir, 'SKILL.md'))).toBe(true);
  });

  test('skipped runtime roots with non-gstack files never advise destructive ./setup and warn across Codex, non-Codex hosts, and multi-survivors', () => {
    // 2a. Single skipped Codex root containing personal non-gstack files must NOT suggest ./setup --host codex.
    const defProfile = path.join(home, '.codex');
    const d = makeCodexProfile(defProfile, sharedCheckout);
    fs.writeFileSync(path.join(d.root, 'notes.md'), 'personal notes\n');
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', d.skills, d.root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    const rCodex = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(rCodex.status, rCodex.stderr).toBe(2);
    expect(rCodex.stderr).toContain('non-gstack files');
    expect(rCodex.stderr).not.toContain('./setup --host codex');
    expect(rCodex.stderr).toContain('--keep-state');

    // 2b. Non-Codex host (factory) skipped for personal files must warn about non-gstack files and NEVER suggest ./setup --host factory.
    fs.rmSync(defProfile, { recursive: true, force: true });
    const factorySkills = path.join(home, '.factory', 'skills');
    const factoryRoot = path.join(factorySkills, 'gstack');
    fs.mkdirSync(factoryRoot, { recursive: true });
    fs.writeFileSync(path.join(factoryRoot, 'SKILL.md'), '<!-- AUTO-GENERATED from SKILL.md.tmpl -->\n');
    fs.writeFileSync(path.join(factoryRoot, '.source-path'), sharedCheckout + '\n');
    fs.writeFileSync(path.join(factoryRoot, 'my-notes.txt'), 'keep me\n');
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['factory', 'global', '-', factorySkills, factoryRoot, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    const rFactory = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(rFactory.status, rFactory.stderr).toBe(2);
    expect(rFactory.stderr).toContain('non-gstack files');
    expect(rFactory.stderr).toContain(factoryRoot);
    expect(rFactory.stderr).not.toContain('./setup --host factory');

    // 2c. Multi-survivor (skipped factory root + clean custom Codex profile) warns about skipped factory root
    //     and ONLY emits ./setup for the clean custom Codex profile (never ./setup --host factory).
    const cleanCodex = path.join(tmp, 'clean-codex');
    const c = makeCodexProfile(cleanCodex, sharedCheckout);
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['factory', 'global', '-', factorySkills, factoryRoot, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', c.skills, c.root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    const rMulti = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(rMulti.status, rMulti.stderr).toBe(2);
    expect(rMulti.stderr).toContain('non-gstack files');
    expect(rMulti.stderr).toContain(factoryRoot);
    expect(rMulti.stderr).not.toContain('./setup --host factory');
    expect(rMulti.stderr).toContain(`CODEX_HOME=${cleanCodex}`);
  });

  test('unselected surviving custom Codex profile with personal files in skills/gstack warns instead of advising destructive ./setup', () => {
    // 1. Single unselected custom Codex profile with personal notes.md inside skills/gstack.
    const mixedCustom = path.join(tmp, 'mixed-custom-codex');
    const m = makeCodexProfile(mixedCustom, sharedCheckout);
    fs.writeFileSync(path.join(m.root, 'notes.md'), 'personal notes in unselected profile\n');
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', m.skills, m.root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    const rMixedOnly = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(rMixedOnly.status, rMixedOnly.stderr).toBe(2);
    expect(rMixedOnly.stderr).toContain('non-gstack files');
    expect(rMixedOnly.stderr).toContain(m.root);
    expect(rMixedOnly.stderr).not.toContain('./setup --host codex');
    expect(fs.readFileSync(path.join(m.root, 'notes.md'), 'utf8')).toBe('personal notes in unselected profile\n');

    // 2. Mixed unselected custom Codex profile alongside a clean unselected custom Codex profile:
    //    warns about the mixed profile and ONLY emits ./setup for the clean profile.
    const cleanCustom = path.join(tmp, 'clean-custom-codex');
    const c = makeCodexProfile(cleanCustom, sharedCheckout);
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', m.skills, m.root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', c.skills, c.root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    const rMixedAndClean = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(rMixedAndClean.status, rMixedAndClean.stderr).toBe(2);
    expect(rMixedAndClean.stderr).toContain('non-gstack files');
    expect(rMixedAndClean.stderr).toContain(m.root);
    expect(rMixedAndClean.stderr).not.toContain(`CODEX_HOME=${mixedCustom}`);
    expect(rMixedAndClean.stderr).toContain(`CODEX_HOME=${cleanCustom}`);
  });

  test('unselected surviving custom Codex profile with .git or .gstack/.git inside skills/gstack warns instead of advising destructive ./setup', () => {
    const gitCustom = path.join(tmp, 'git-custom-codex');
    const g = makeCodexProfile(gitCustom, sharedCheckout);
    fs.mkdirSync(path.join(g.root, '.git'), { recursive: true });
    fs.writeFileSync(path.join(g.root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.mkdirSync(path.join(g.root, '.gstack', '.git'), { recursive: true });
    fs.writeFileSync(path.join(g.root, '.gstack', '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(g.root, '.gstack', 'user-notes.md'), 'keep me\n');
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', g.skills, g.root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    const rGit = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(rGit.status, rGit.stderr).toBe(2);
    expect(rGit.stderr).toContain('non-gstack files');
    expect(rGit.stderr).toContain(g.root);
    expect(rGit.stderr).not.toContain('./setup --host codex');
    expect(fs.existsSync(path.join(g.root, '.gstack', 'user-notes.md'))).toBe(true);

    // Nested .git inside an allowlisted subdir (sections/.git) with no top-level .git also fails closed.
    const nestedCustom = path.join(tmp, 'nested-git-codex');
    const n = makeCodexProfile(nestedCustom, sharedCheckout);
    fs.mkdirSync(path.join(n.root, 'sections', '.git'), { recursive: true });
    fs.writeFileSync(path.join(n.root, 'sections', '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', n.skills, n.root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    const rNested = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(rNested.status, rNested.stderr).toBe(2);
    expect(rNested.stderr).toContain('non-gstack files');
    expect(rNested.stderr).toContain(n.root);
    expect(rNested.stderr).not.toContain('./setup --host codex');
  });

  test('clean surviving checkout-backed openclaw and hermes worktrees emit git worktree move recovery advice instead of false mixed-root warnings', () => {
    const repo = path.join(tmp, 'harness-wt-repo');
    fs.mkdirSync(repo, { recursive: true });
    const gitEnv = {
      ...process.env,
      HOME: home,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_CONFIG_NOSYSTEM: '1',
    };
    const git = (args: string[], cwd = repo) => spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', timeout: 30_000 });
    expect(git(['init', '-q', '-b', 'main']).status).toBe(0);
    fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
    expect(git(['add', 'README.md']).status).toBe(0);
    expect(git(['commit', '-q', '-m', 'init']).status).toBe(0);
    const wtDir = path.join(repo, '.gstack-worktrees', 'harness-lane');
    fs.mkdirSync(path.dirname(wtDir), { recursive: true });
    expect(git(['worktree', 'add', '-q', '-b', 'harness-lane', wtDir]).status).toBe(0);
    makeMockCheckout(wtDir);
    fs.writeFileSync(path.join(wtDir, 'package.json'), '{"name":"gstack"}\n');
    expect(git(['add', '.'], wtDir).status).toBe(0);
    expect(git(['commit', '-q', '-m', 'gstack'], wtDir).status).toBe(0);

    // OpenClaw registers $SOURCE_GSTACK_DIR as install_root and ~/.openclaw/skills as dest.
    const ocDest = path.join(home, '.openclaw', 'skills');
    fs.mkdirSync(ocDest, { recursive: true });
    writeRegistry([
      ['openclaw', 'global', '-', ocDest, wtDir, wtDir, '1.0.0', '-', '-', '2026-01-01T00:00:00Z'],
    ], state);
    const rOc = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force'], { cwd: repo });
    expect(rOc.status, rOc.stderr).toBe(2);
    expect(rOc.stderr).not.toContain('non-gstack files');
    expect(rOc.stderr).toContain('worktree move');
    expect(rOc.stderr).toContain('./setup --host openclaw');

    // Hermes registers $SOURCE_GSTACK_DIR as install_root and ~/.hermes/skills/gstack as dest.
    const hermesDest = path.join(home, '.hermes', 'skills', 'gstack');
    fs.mkdirSync(hermesDest, { recursive: true });
    writeRegistry([
      ['hermes', 'global', '-', hermesDest, wtDir, wtDir, '1.0.0', '-', '-', '2026-01-01T00:00:00Z'],
    ], state);
    const rHermes = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force'], { cwd: repo });
    expect(rHermes.status, rHermes.stderr).toBe(2);
    expect(rHermes.stderr).not.toContain('non-gstack files');
    expect(rHermes.stderr).toContain('worktree move');
    expect(rHermes.stderr).toContain('./setup --host hermes');
  });

  test('unselected surviving Codex profile with personal files or .git in a sibling skills/gstack-* dir warns instead of advising ./setup', () => {
    // 1. Clean skills/gstack/ + mixed sibling skills/gstack-review/ with personal notes.
    const sibNotesCustom = path.join(tmp, 'sib-notes-codex');
    const sn = makeCodexProfile(sibNotesCustom, sharedCheckout, { copied: true });
    const sibReview = path.join(sn.skills, 'gstack-review');
    fs.writeFileSync(path.join(sibReview, 'my-notes.md'), 'personal review notes\n');
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', sn.skills, sn.root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    const rSibNotes = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(rSibNotes.status, rSibNotes.stderr).toBe(2);
    expect(rSibNotes.stderr).toContain('non-gstack files');
    expect(rSibNotes.stderr).toContain(sibReview);
    expect(rSibNotes.stderr).not.toContain('./setup --host codex');
    expect(fs.readFileSync(path.join(sibReview, 'my-notes.md'), 'utf8')).toBe('personal review notes\n');

    // 2. Clean skills/gstack/ + sibling skills/gstack-review/ holding .git.
    const sibGitCustom = path.join(tmp, 'sib-git-codex');
    const sg = makeCodexProfile(sibGitCustom, sharedCheckout, { copied: true });
    const sibGitReview = path.join(sg.skills, 'gstack-review');
    fs.mkdirSync(path.join(sibGitReview, '.git'), { recursive: true });
    fs.writeFileSync(path.join(sibGitReview, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', sg.skills, sg.root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    const rSibGit = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(rSibGit.status, rSibGit.stderr).toBe(2);
    expect(rSibGit.stderr).toContain('non-gstack files');
    expect(rSibGit.stderr).toContain(sibGitReview);
    expect(rSibGit.stderr).not.toContain('./setup --host codex');
  });

  test('.source-path without a trailing newline still triggers refusal and protects shared checkout', () => {
    const custom = path.join(tmp, 'no-newline-codex');
    const { skills, root } = makeCodexProfile(custom, sharedCheckout, { copied: true });
    // Overwrite .source-path WITHOUT trailing newline.
    fs.writeFileSync(path.join(root, '.source-path'), sharedCheckout);
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', skills, root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    const r = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toContain('.source-path points into');
    expect(fs.existsSync(sharedCheckout)).toBe(true);
  });

  test('invoking gstack-uninstall with --keep-state preserves --keep-state in all printed recovery commands', () => {
    // Single Codex survivor
    const custom = path.join(tmp, 'keep-state-codex');
    const { skills, root } = makeCodexProfile(custom, sharedCheckout);
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', skills, root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    const rSingle = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(rSingle.status, rSingle.stderr).toBe(2);
    expect(rSingle.stderr).toContain('then re-run gstack-uninstall --keep-state');

    // Multi-survivor checkout
    const custom2 = path.join(tmp, 'keep-state-codex-2');
    const c2 = makeCodexProfile(custom2, sharedCheckout);
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', skills, root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', c2.skills, c2.root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    const rMulti = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(rMulti.status, rMulti.stderr).toBe(2);
    expect(rMulti.stderr).toContain('then re-run gstack-uninstall --keep-state');
  });

  test('unlinking a symlinked ~/.gstack without --keep-state still reconciles the physical target installs.tsv', () => {
    const volState = path.join(tmp, 'vol-reconcile');
    fs.mkdirSync(volState, { recursive: true });
    fs.symlinkSync(volState, state);
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ], volState);

    const r = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force'], { env: { GSTACK_STATE_ROOT: undefined } });
    expect(r.status, r.stderr).toBe(0);
    expect(() => fs.lstatSync(state)).toThrow();
    expect(fs.existsSync(sharedCheckout)).toBe(false);
    expect(readRegistry(volState)).toEqual([]);
  });

  test('registered git worktree dependent advises git worktree move instead of plain mv, and custom CLAUDE_CONFIG_DIR survivor omits bogus ./setup --host claude', () => {
    // 1. Custom CLAUDE_CONFIG_DIR global survivor pointing at sharedCheckout
    const customClaudeSkills = path.join(tmp, 'custom-claude', 'skills');
    const customClaudeRoot = path.join(customClaudeSkills, 'gstack');
    fs.mkdirSync(customClaudeSkills, { recursive: true });
    fs.symlinkSync(sharedCheckout, customClaudeRoot, 'dir');
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['claude', 'global', '-', customClaudeSkills, customClaudeRoot, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    const rClaude = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(rClaude.status, rClaude.stderr).toBe(2);
    expect(rClaude.stderr).not.toContain('./setup --host claude');
    expect(rClaude.stderr).toContain('then re-run gstack-uninstall --keep-state');

    // 2. Registered git worktree dependent advises git worktree move instead of mv
    const repo = path.join(tmp, 'wt-move-repo');
    fs.mkdirSync(repo, { recursive: true });
    const gitEnv = {
      ...process.env as Record<string, string>,
      HOME: home,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_CONFIG_NOSYSTEM: '1',
    };
    const git = (args: string[], cwd = repo) => spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', timeout: 30_000 });
    expect(git(['init', '-q', '-b', 'main']).status).toBe(0);
    fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
    expect(git(['add', 'README.md']).status).toBe(0);
    expect(git(['commit', '-q', '-m', 'init']).status).toBe(0);
    const wtDir = path.join(repo, '.gstack-worktrees', 'lane-move');
    fs.mkdirSync(path.dirname(wtDir), { recursive: true });
    expect(git(['worktree', 'add', '-q', '-b', 'lane-move', wtDir]).status).toBe(0);
    makeMockCheckout(wtDir);
    expect(git(['add', '.'], wtDir).status).toBe(0);
    expect(git(['commit', '-q', '-m', 'gstack'], wtDir).status).toBe(0);
    const wtCodex = path.join(tmp, 'wt-move-codex');
    const wtP = makeCodexProfile(wtCodex, wtDir);
    writeRegistry([
      ['codex', 'global', '-', wtP.skills, wtP.root, wtDir, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ], state);
    const rWt = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force'], { cwd: repo });
    expect(rWt.status, rWt.stderr).toBe(2);
    expect(rWt.stderr).toContain('worktree move');
    expect(rWt.stderr).not.toContain(`mv ${wtDir}`);
  });

  test('surviving profile referencing a planned unlink target via a chained intermediate symlink refuses uninstall', () => {
    const realCheckout = path.join(tmp, 'real-checkout');
    makeMockCheckout(realCheckout);
    fs.rmSync(sharedCheckout, { recursive: true, force: true });
    fs.symlinkSync(realCheckout, sharedCheckout, 'dir');

    const activeLink = path.join(home, 'active');
    fs.symlinkSync(sharedCheckout, activeLink, 'dir');

    const custom = path.join(tmp, 'chained-codex');
    const skills = path.join(custom, 'skills');
    const root = path.join(skills, 'gstack');
    fs.mkdirSync(root, { recursive: true });
    fs.symlinkSync(path.join(activeLink, 'bin'), path.join(root, 'bin'), 'dir');

    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, realCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', skills, root, realCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);

    const r = runUninst(path.join(realCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(r.status, r.stderr).toBe(2);
    expect(fs.lstatSync(sharedCheckout).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(root, 'bin'))).toBe(true);
  });

  test('surviving copy-mode install with recorded render directory under ~/.gstack refuses uninstall without --keep-state', () => {
    const projSkills = path.join(tmp, 'proj-copy', '.claude', 'skills');
    const projRoot = path.join(projSkills, 'gstack');
    fs.mkdirSync(projRoot, { recursive: true });
    fs.writeFileSync(path.join(projRoot, 'SKILL.md'), '# copied skill\n');

    const renderDir = path.join(state, 'render', 'installs', 'claude-999');
    const sectionFile = path.join(renderDir, 'review', 'sections', 'body.md');
    fs.mkdirSync(path.dirname(sectionFile), { recursive: true });
    fs.writeFileSync(sectionFile, '# section content\n');

    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['claude', 'project', path.join(tmp, 'proj-copy'), projSkills, projRoot, path.join(tmp, 'other-src'), '1.0.0', 'true', renderDir, '2026-01-01T00:00:00Z'],
    ]);

    const rRefuse = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force']);
    expect(rRefuse.status, rRefuse.stderr).toBe(2);
    expect(rRefuse.stderr).toContain('--keep-state');
    expect(fs.existsSync(sectionFile)).toBe(true);

    const rKeep = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(rKeep.status, rKeep.stderr).toBe(0);
    expect(fs.existsSync(sectionFile)).toBe(true);
  });

  test('surviving profile referencing a planned unlink target via symlink/.. refuses uninstall', () => {
    const realCheckout = path.join(tmp, 'real-checkout');
    makeMockCheckout(realCheckout);
    fs.rmSync(sharedCheckout, { recursive: true, force: true });
    fs.symlinkSync(realCheckout, sharedCheckout, 'dir');

    // Literal symlink/.. target: POSIX traverses sharedCheckout before ascending to tmp/real-checkout.
    const activeLink = path.join(home, 'active');
    fs.symlinkSync(`${sharedCheckout}/../real-checkout`, activeLink, 'dir');
    expect(fs.existsSync(activeLink)).toBe(true);

    const custom = path.join(tmp, 'dotdot-codex');
    const skills = path.join(custom, 'skills');
    const root = path.join(skills, 'gstack');
    fs.mkdirSync(root, { recursive: true });
    fs.symlinkSync(path.join(activeLink, 'bin'), path.join(root, 'bin'), 'dir');
    expect(fs.existsSync(path.join(root, 'bin'))).toBe(true);

    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, realCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', skills, root, realCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);

    const r = runUninst(path.join(realCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(r.status, r.stderr).toBe(2);
    expect(fs.lstatSync(sharedCheckout).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(root, 'bin'))).toBe(true);
  });

  test('dual registries (GSTACK_HOME != ~/.gstack) do not let a committed row mask a ~/.gstack render + .root row for a copy-mode install', () => {
    const customState = path.join(tmp, 'custom-gstack-home');
    const otherSrc = path.join(tmp, 'other-src');
    const custom = path.join(tmp, 'dual-reg-codex');
    const skills = path.join(custom, 'skills');
    const root = path.join(skills, 'gstack');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'SKILL.md'), '# copied codex skill\n');

    const renderDir = path.join(state, 'render', 'installs', 'codex-123');
    const sectionFile = path.join(renderDir, 'review', 'sections', 'body.md');
    fs.mkdirSync(path.dirname(sectionFile), { recursive: true });
    fs.writeFileSync(sectionFile, '# rendered section\n');
    const renderRoot = `${renderDir}.root`;
    fs.symlinkSync(root, renderRoot, 'dir');

    // GSTACK_HOME/installs.tsv (scanned first) records committed; ~/.gstack/installs.tsv records renderDir.
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', skills, root, otherSrc, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ], customState);
    writeRegistry([
      ['codex', 'global', '-', skills, root, otherSrc, '1.0.0', 'true', renderDir, '2026-01-01T00:00:00Z'],
    ], state);

    const dualEnv = { GSTACK_STATE_ROOT: undefined, GSTACK_HOME: customState };
    const rRefuse = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force'], { env: dualEnv });
    expect(rRefuse.status, rRefuse.stderr).toBe(2);
    expect(rRefuse.stderr).toContain('--keep-state');
    expect(fs.existsSync(sectionFile)).toBe(true);
    expect(fs.lstatSync(renderRoot).isSymbolicLink()).toBe(true);

    const rKeep = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state'], { env: dualEnv });
    expect(rKeep.status, rKeep.stderr).toBe(0);
    expect(fs.existsSync(sectionFile)).toBe(true);
    expect(fs.lstatSync(renderRoot).isSymbolicLink()).toBe(true);
  });

  test('surviving profile referencing a planned unlink target via relative chained symlinks refuses uninstall', () => {
    const realCheckout = path.join(tmp, 'real-rel-checkout');
    makeMockCheckout(realCheckout);
    fs.rmSync(sharedCheckout, { recursive: true, force: true });
    fs.symlinkSync(realCheckout, sharedCheckout, 'dir');

    const linksDir = path.join(home, 'links');
    fs.mkdirSync(linksDir, { recursive: true });
    fs.symlinkSync('../.claude/skills/gstack', path.join(linksDir, 'hop1'), 'dir');
    fs.symlinkSync('hop1', path.join(linksDir, 'hop2'), 'dir');

    const custom = path.join(home, 'rel-codex');
    const skills = path.join(custom, 'skills');
    const root = path.join(skills, 'gstack');
    fs.mkdirSync(root, { recursive: true });
    fs.symlinkSync('../../../links/hop2/bin', path.join(root, 'bin'), 'dir');
    expect(fs.existsSync(path.join(root, 'bin'))).toBe(true);

    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, realCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', skills, root, realCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);

    const r = runUninst(path.join(realCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(r.status, r.stderr).toBe(2);
    expect(fs.lstatSync(sharedCheckout).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(root, 'bin'))).toBe(true);
  });

  test('surviving profile containing a symlink cycle terminates cleanly and still catches real dependencies', () => {
    const otherCheckout = path.join(tmp, 'cycle-other-checkout');
    makeMockCheckout(otherCheckout);

    const cycleA = path.join(tmp, 'cycle-a');
    const cycleB = path.join(tmp, 'cycle-b');
    fs.symlinkSync(cycleB, cycleA, 'dir');
    fs.symlinkSync(cycleA, cycleB, 'dir');

    const custom = path.join(tmp, 'cycle-codex');
    const skills = path.join(custom, 'skills');
    const root = path.join(skills, 'gstack');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'SKILL.md'), '# skill\n');
    fs.symlinkSync(cycleA, path.join(root, 'loop'), 'dir');
    fs.symlinkSync(path.join(sharedCheckout, 'bin'), path.join(root, 'bin'), 'dir');

    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', skills, root, otherCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);

    // With a cycle alongside a real dependency on sharedCheckout, uninstall terminates and refuses (exit 2).
    const rRefuse = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(rRefuse.status, rRefuse.stderr).toBe(2);
    expect(fs.existsSync(sharedCheckout)).toBe(true);

    // Removing the dependency on sharedCheckout leaves only the cycle: uninstall must terminate cleanly (exit 0).
    fs.unlinkSync(path.join(root, 'bin'));
    const rClean = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(rClean.status, rClean.stderr).toBe(0);
    expect(fs.existsSync(sharedCheckout)).toBe(false);
  });

  test('surviving copy-mode install whose render.root alias lives under ~/.gstack refuses plain uninstall even if render dir is absent', () => {
    const projSkills = path.join(tmp, 'my proj', '.claude', 'skills');
    const projRoot = path.join(projSkills, 'gstack');
    fs.mkdirSync(projRoot, { recursive: true });
    fs.writeFileSync(path.join(projRoot, 'SKILL.md'), '# copied skill with spaces in path\n');

    const renderDir = path.join(state, 'render', 'installs', 'claude-space-1');
    const renderRoot = `${renderDir}.root`;
    fs.mkdirSync(path.dirname(renderRoot), { recursive: true });
    fs.symlinkSync(projRoot, renderRoot, 'dir');

    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['claude', 'project', path.join(tmp, 'my proj'), projSkills, projRoot, path.join(tmp, 'other-src'), '1.0.0', 'true', renderDir, '2026-01-01T00:00:00Z'],
    ]);

    const rRefuse = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force']);
    expect(rRefuse.status, rRefuse.stderr).toBe(2);
    expect(rRefuse.stderr).toContain('--keep-state');
    expect(fs.lstatSync(renderRoot).isSymbolicLink()).toBe(true);

    const rKeep = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
    expect(rKeep.status, rKeep.stderr).toBe(0);
    expect(fs.lstatSync(renderRoot).isSymbolicLink()).toBe(true);
  });

  test('dual default + custom copy-mode Codex profiles depending on ~/.gstack render dirs refuse without emitting a deadlocking CODEX_HOME switch hint', () => {
    const otherSrc = path.join(tmp, 'other-render-src');
    const defSkills = path.join(home, '.codex', 'skills');
    const defRoot = path.join(defSkills, 'gstack');
    fs.mkdirSync(defRoot, { recursive: true });
    fs.writeFileSync(path.join(defRoot, 'SKILL.md'), '<!-- AUTO-GENERATED from SKILL.md.tmpl -->\n<!-- Regenerate: bun run gen:skill-docs -->\n');

    const customCodex = path.join(tmp, 'render-custom-codex');
    const customSkills = path.join(customCodex, 'skills');
    const customRoot = path.join(customSkills, 'gstack');
    fs.mkdirSync(customRoot, { recursive: true });
    fs.writeFileSync(path.join(customRoot, 'SKILL.md'), '<!-- AUTO-GENERATED from SKILL.md.tmpl -->\n<!-- Regenerate: bun run gen:skill-docs -->\n');

    const renderDef = path.join(state, 'render', 'installs', 'codex-def');
    const renderCustom = path.join(state, 'render', 'installs', 'codex-custom');
    fs.mkdirSync(path.join(renderDef, 'review'), { recursive: true });
    fs.writeFileSync(path.join(renderDef, 'review', 'SKILL.md'), '# default render\n');
    fs.mkdirSync(path.join(renderCustom, 'review'), { recursive: true });
    fs.writeFileSync(path.join(renderCustom, 'review', 'SKILL.md'), '# custom render\n');

    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', defSkills, defRoot, otherSrc, '1.0.0', 'true', renderDef, '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', customSkills, customRoot, otherSrc, '1.0.0', 'true', renderCustom, '2026-01-01T00:00:00Z'],
    ]);

    const rRefuse = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force']);
    expect(rRefuse.status, rRefuse.stderr).toBe(2);
    expect(rRefuse.stderr).toContain('--keep-state');
    expect(rRefuse.stderr).not.toContain(`CODEX_HOME=${customCodex}`);
    expect(fs.existsSync(path.join(renderDef, 'review', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(renderCustom, 'review', 'SKILL.md'))).toBe(true);
  });

  test.skipIf(!canRevokeReads())('unreadable surviving profile root, .source-path, nested subdir, or 0600 ancestor fails closed instead of deleting sharedCheckout', () => {
    // 1. Unsearchable 0600 ancestor above surviving custom Codex profile.
    const lockedParent = path.join(tmp, 'locked-surv-parent');
    const lockedCodex = path.join(lockedParent, 'codex');
    const lc = makeCodexProfile(lockedCodex, sharedCheckout, { copied: true });
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', lc.skills, lc.root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    fs.chmodSync(lockedParent, 0o600);
    try {
      const rAnc = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
      expect(rAnc.status, rAnc.stderr).toBe(2);
      expect(fs.existsSync(sharedCheckout)).toBe(true);
    } finally {
      fs.chmodSync(lockedParent, 0o700);
    }

    // 2. Unreadable 0000 .source-path inside copy-mode surviving profile.
    const spCodex = path.join(tmp, 'unreadable-srcpath-codex');
    const sp = makeCodexProfile(spCodex, sharedCheckout, { copied: true });
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', sp.skills, sp.root, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    fs.chmodSync(path.join(sp.root, '.source-path'), 0o000);
    try {
      const rSp = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
      expect(rSp.status, rSp.stderr).toBe(2);
      expect(fs.existsSync(sharedCheckout)).toBe(true);
    } finally {
      fs.chmodSync(path.join(sp.root, '.source-path'), 0o644);
    }

    // 3. Unreadable 0000 surviving install_root directory.
    fs.chmodSync(sp.root, 0o000);
    try {
      const rRoot = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
      expect(rRoot.status, rRoot.stderr).toBe(2);
      expect(fs.existsSync(sharedCheckout)).toBe(true);
    } finally {
      fs.chmodSync(sp.root, 0o755);
    }

    // 4. Unreadable 0000 nested subdirectory inside surviving install_root (find EACCES).
    const subCodex = path.join(tmp, 'unreadable-sub-codex');
    const subSkills = path.join(subCodex, 'skills');
    const subRoot = path.join(subSkills, 'gstack');
    const subDir = path.join(subRoot, 'nested');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subRoot, 'SKILL.md'), '<!-- AUTO-GENERATED from SKILL.md.tmpl -->\n');
    fs.symlinkSync(path.join(sharedCheckout, 'bin'), path.join(subDir, 'bin'), 'dir');
    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['codex', 'global', '-', subSkills, subRoot, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);
    fs.chmodSync(subDir, 0o000);
    try {
      const rSub = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state']);
      expect(rSub.status, rSub.stderr).toBe(2);
      expect(fs.existsSync(sharedCheckout)).toBe(true);
    } finally {
      fs.chmodSync(subDir, 0o755);
    }
  });

  test('setup --local project row sharing install_root with global Claude install refuses uninstall from outside the project and succeeds from inside', () => {
    const proj = path.join(tmp, 'local-proj');
    fs.mkdirSync(proj, { recursive: true });
    const gitEnv = {
      ...process.env,
      HOME: home,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_CONFIG_NOSYSTEM: '1',
    };
    const git = (args: string[]) => spawnSync('git', args, { cwd: proj, env: gitEnv, encoding: 'utf8', timeout: 30_000 });
    expect(git(['init', '-q', '-b', 'main']).status).toBe(0);
    fs.writeFileSync(path.join(proj, 'README.md'), 'hi\n');
    expect(git(['add', 'README.md']).status).toBe(0);
    expect(git(['commit', '-q', '-m', 'init']).status).toBe(0);

    const projSkills = path.join(proj, '.claude', 'skills');
    const qaDir = path.join(projSkills, 'qa');
    fs.mkdirSync(qaDir, { recursive: true });
    fs.mkdirSync(path.join(sharedCheckout, 'qa'), { recursive: true });
    fs.writeFileSync(path.join(sharedCheckout, 'qa', 'SKILL.md'), '---\nname: qa\n---\n<!-- AUTO-GENERATED from qa/SKILL.md.tmpl -->\n<!-- Regenerate: bun run gen:skill-docs -->\n');
    fs.symlinkSync(path.join(sharedCheckout, 'qa', 'SKILL.md'), path.join(qaDir, 'SKILL.md'));

    writeRegistry([
      ['claude', 'global', '-', path.join(home, '.claude/skills'), sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
      ['claude', 'project', proj, projSkills, sharedCheckout, sharedCheckout, '1.0.0', 'true', 'committed', '2026-01-01T00:00:00Z'],
    ]);

    // From outside proj ($HOME), global uninstall must refuse (exit 2) so proj/.claude/skills/qa/SKILL.md never dangles.
    const rOutside = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state'], { cwd: home });
    expect(rOutside.status, rOutside.stderr).toBe(2);
    expect(rOutside.stderr).toContain(projSkills);
    expect(rOutside.stderr).not.toContain('non-gstack files');
    expect(fs.existsSync(sharedCheckout)).toBe(true);
    expect(fs.existsSync(path.join(qaDir, 'SKILL.md'))).toBe(true);

    // From inside proj, both global and project-local skills are in the deletion plan so uninstall succeeds (exit 0).
    const rInside = runUninst(path.join(sharedCheckout, 'bin/gstack-uninstall'), ['--force', '--keep-state'], { cwd: proj });
    expect(rInside.status, rInside.stderr).toBe(0);
    expect(fs.existsSync(sharedCheckout)).toBe(false);
    expect(fs.existsSync(qaDir)).toBe(false);
  });
});


