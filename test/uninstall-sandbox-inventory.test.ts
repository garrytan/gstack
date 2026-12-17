/**
 * Independent end-to-end sandbox $HOME before/after filesystem inventory tests
 * for bin/gstack-uninstall.
 *
 * Every test runs against a fresh isolated temp $HOME and project git repo
 * (never touching the host $HOME), records a complete recursive lstat/SHA-256/
 * readlink inventory before and after uninstall, and asserts zero changes
 * outside explicitly owned, previewed objects across:
 *   (a) unowned children (dotfiles, sibling skills, custom ~/.claude & ~/.config files, mixed dirs)
 *   (b) nested kept state roots (refusal + external kept state positive control)
 *   (c) symlinks (user relative/absolute/dangling/gstack-named symlinks + owned symlinks)
 *   (d) user edits after preview (post-preview edits to bannered SKILL.md, managed command, or non-git global root)
 *   (e) refusal before first mutation (100% empty before/after diff on refusal)
 *   (f) actual removal of owned items (positive control with preview parity)
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const UNINSTALL = path.join(ROOT, 'bin', 'gstack-uninstall');
const BANNER = '<!-- AUTO-GENERATED from SKILL.md.tmpl - DO NOT EDIT DIRECTLY -->\n';

interface InventoryEntry {
  kind: 'file' | 'dir' | 'symlink';
  sha256?: string;
  size?: number;
  target?: string;
}

type Inventory = Map<string, InventoryEntry>;

function genSkillMd(name: string): string {
  return `---\nname: ${name}\ndescription: test\n---\n${BANNER}# ${name}\n`;
}

function writeFile(filePath: string, content: string | Buffer, mode?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  if (mode !== undefined) fs.chmodSync(filePath, mode);
}

/** Recursively snapshot every path under root using lstat (never following symlinks). */
function snapshotTree(root: string): Inventory {
  const inv: Inventory = new Map();
  const walk = (dir: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (rel === 'home/.capy' || rel === 'home/.capy/git-shim.log') continue;
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        inv.set(rel, { kind: 'symlink', target: fs.readlinkSync(full) });
      } else if (st.isDirectory()) {
        inv.set(rel, { kind: 'dir' });
        walk(full);
      } else if (st.isFile()) {
        const bytes = fs.readFileSync(full);
        inv.set(rel, {
          kind: 'file',
          size: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        });
      }
    }
  };
  walk(root);
  return inv;
}

function diffInventories(before: Inventory, after: Inventory): {
  removed: string[];
  added: string[];
  changed: Array<{ path: string; before: InventoryEntry; after: InventoryEntry }>;
} {
  const removed: string[] = [];
  const added: string[] = [];
  const changed: Array<{ path: string; before: InventoryEntry; after: InventoryEntry }> = [];
  for (const [rel, b] of before.entries()) {
    const a = after.get(rel);
    if (!a) {
      removed.push(rel);
    } else if (a.kind !== b.kind || a.sha256 !== b.sha256 || a.size !== b.size || a.target !== b.target) {
      changed.push({ path: rel, before: b, after: a });
    }
  }
  for (const rel of after.keys()) {
    if (!before.has(rel)) added.push(rel);
  }
  return { removed: removed.sort(), added: added.sort(), changed };
}

/** Extract exact previewed removal target paths printed before the confirmation prompt. */
function parsePreviewTargets(stdout: string): string[] {
  const promptIdx = stdout.indexOf('Continue? [y/N]');
  if (promptIdx < 0) return [];
  const head = stdout.slice(0, promptIdx);
  const leftIdx = head.indexOf('Left in place');
  const section = leftIdx >= 0 ? head.slice(0, leftIdx) : head;
  const targets: string[] = [];
  for (const line of section.split('\n')) {
    if (!line.startsWith('  ')) continue;
    const trimmed = line.slice(2).trim();
    if (!trimmed || trimmed.startsWith('(kept) ') || trimmed.startsWith('browse daemon ')) continue;
    // Strip trailing annotations like " (symlink)", " (project-local)", " (browse state + reports; ...)"
    const cleaned = trimmed.replace(/ \([^)]*\)$/, '').replace(/\/+$/, '');
    targets.push(cleaned);
  }
  return targets;
}

function neutralTmpRoot(): string {
  let base = os.tmpdir();
  if (base.split(path.sep).includes('gstack')) base = fs.realpathSync('/tmp');
  return base;
}

describe.skipIf(process.platform === 'win32')(
  'gstack-uninstall independent full before/after sandbox filesystem inventory',
  () => {
    let outerTmp: string;
    let sandboxRoot: string;
    let bunCacheDir: string;
    let sandboxHome: string;
    let projRepo: string;
    let externalDir: string;
    let installRoot: string;

    function git(args: string[], cwd: string): string {
      const r = spawnSync('git', args, {
        cwd,
        encoding: 'utf-8',
        stdio: 'pipe',
        timeout: 30_000,
        env: {
          ...process.env,
          HOME: sandboxHome,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_COUNT: '2',
          GIT_CONFIG_KEY_0: 'gc.auto',
          GIT_CONFIG_VALUE_0: '0',
          GIT_CONFIG_KEY_1: 'maintenance.auto',
          GIT_CONFIG_VALUE_1: 'false',
        },
      });
      if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
      return r.stdout;
    }

    function sandboxEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined) env[k] = v;
      }
      env.HOME = sandboxHome;
      env.GSTACK_DIR = installRoot;
      env.GIT_CONFIG_COUNT = '2';
      env.GIT_CONFIG_KEY_0 = 'gc.auto';
      env.GIT_CONFIG_VALUE_0 = '0';
      env.GIT_CONFIG_KEY_1 = 'maintenance.auto';
      env.GIT_CONFIG_VALUE_1 = 'false';
      env.BUN_INSTALL = bunCacheDir;
      env.BUN_INSTALL_CACHE_DIR = bunCacheDir;
      env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = '0';
      // Clear every host/state override so uninstall can never touch the real host $HOME.
      for (const k of [
        'CODEX_HOME',
        'CLAUDE_CONFIG_DIR',
        'GSTACK_SETTINGS_FILE',
        'GSTACK_HOME',
        'GSTACK_STATE_ROOT',
        'GSTACK_STATE_DIR',
        'CLAUDE_PLUGIN_DATA',
        'XDG_CONFIG_HOME',
      ]) {
        delete env[k];
      }
      for (const [k, v] of Object.entries(extra)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
      }
      return env;
    }

    function runUninstall(
      args: string[],
      opts: { env?: Record<string, string | undefined>; input?: string; cwd?: string } = {},
    ) {
      const r = spawnSync('bash', [UNINSTALL, ...args], {
        cwd: opts.cwd ?? projRepo,
        encoding: 'utf-8',
        stdio: 'pipe',
        input: opts.input,
        timeout: 30_000,
        env: sandboxEnv(opts.env),
      });
      return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    }

    function relOf(absPath: string): string {
      return path.relative(sandboxRoot, absPath).split(path.sep).join('/');
    }

    beforeEach(() => {
      outerTmp = fs.realpathSync(fs.mkdtempSync(path.join(neutralTmpRoot(), 'uninstall-sandbox-inv-')));
      sandboxRoot = path.join(outerTmp, 'sandbox');
      bunCacheDir = path.join(outerTmp, 'bun-cache');
      fs.mkdirSync(sandboxRoot, { recursive: true });
      fs.mkdirSync(bunCacheDir, { recursive: true });
      sandboxHome = path.join(sandboxRoot, 'home');
      projRepo = path.join(sandboxRoot, 'repo');
      externalDir = path.join(sandboxRoot, 'external');
      installRoot = path.join(sandboxHome, '.claude', 'skills', 'gstack');

      // 1. Owned gstack global install + per-skill links/dirs across supported hosts.
      for (const skill of ['review', 'ship', 'qa']) {
        writeFile(path.join(installRoot, skill, 'SKILL.md'), genSkillMd(skill));
      }
      writeFile(path.join(installRoot, 'SKILL.md'), genSkillMd('gstack'));
      writeFile(path.join(installRoot, 'VERSION'), '1.0.0\n');
      writeFile(path.join(installRoot, 'setup'), '#!/usr/bin/env bash\n', 0o755);
      writeFile(path.join(installRoot, 'bin', 'gstack-relink'), '#!/usr/bin/env bash\n', 0o755);

      fs.symlinkSync('gstack/review', path.join(sandboxHome, '.claude', 'skills', 'review'));
      fs.mkdirSync(path.join(sandboxHome, '.claude', 'skills', 'gstack-ship'), { recursive: true });
      fs.symlinkSync('../gstack/ship/SKILL.md', path.join(sandboxHome, '.claude', 'skills', 'gstack-ship', 'SKILL.md'));
      writeFile(path.join(sandboxHome, '.claude', 'skills', 'gstack-ship', '.gstack-owned'), installRoot + '\n');
      writeFile(path.join(sandboxHome, '.claude', 'skills', '_gstack-command', 'SKILL.md'), genSkillMd('_gstack-command'));

      // Non-Claude host owned installs (Codex, Cursor, Factory, Kiro, OpenCode, Copilot, Gemini, Antigravity)
      const renderReview = path.join(installRoot, '.agents', 'skills', 'gstack-review');
      writeFile(path.join(renderReview, 'SKILL.md'), genSkillMd('gstack-review'));
      fs.mkdirSync(path.join(sandboxHome, '.codex', 'skills'), { recursive: true });
      writeFile(path.join(sandboxHome, '.codex', 'skills', 'gstack', 'SKILL.md'), genSkillMd('gstack'));
      writeFile(path.join(sandboxHome, '.codex', 'skills', 'gstack', '.source-path'), installRoot + '\n');
      fs.symlinkSync(renderReview, path.join(sandboxHome, '.codex', 'skills', 'gstack-review'));

      for (const hostDir of [
        path.join(sandboxHome, '.cursor', 'skills'),
        path.join(sandboxHome, '.factory', 'skills'),
        path.join(sandboxHome, '.kiro', 'skills'),
        path.join(sandboxHome, '.config', 'opencode', 'skills'),
        path.join(sandboxHome, '.copilot', 'skills'),
        path.join(sandboxHome, '.gemini', 'skills'),
        path.join(sandboxHome, '.gemini', 'antigravity-cli', 'skills'),
      ]) {
        writeFile(path.join(hostDir, 'gstack-review', 'SKILL.md'), genSkillMd('gstack-review'));
      }
      writeFile(
        path.join(sandboxHome, '.config', 'opencode', 'commands', 'gstack-review.md'),
        '<!-- gstack-managed command -->\n# Review\n',
      );
      writeFile(path.join(sandboxHome, '.gstack', 'config.json'), '{"telemetry":"off"}\n');
      writeFile(path.join(sandboxHome, '.gstack', 'projects', 'demo', 'state.json'), '{"ok":true}\n');

      // 2. Realistic unowned user files, dotfiles, binary files, custom ~/.claude & ~/.config files, sibling skills.
      writeFile(path.join(sandboxHome, '.bashrc'), 'export EDITOR=vim\n');
      writeFile(path.join(sandboxHome, '.zshrc'), 'setopt prompt_subst\n');
      writeFile(path.join(sandboxHome, '.profile'), 'PATH="$HOME/.local/bin:$PATH"\n');
      writeFile(path.join(sandboxHome, '.gitconfig'), '[user]\n  name = Sandbox User\n');
      writeFile(path.join(sandboxHome, '.ssh', 'config'), 'Host *\n  AddKeysToAgent yes\n', 0o600);
      writeFile(path.join(sandboxHome, '.local', 'bin', 'my-cli'), '#!/bin/sh\necho hi\n', 0o755);
      writeFile(path.join(sandboxHome, '.gstack-dev', 'eval-cache.json'), '{"keep":true}\n');
      writeFile(path.join(sandboxHome, 'Documents', 'notes.txt'), 'important personal notes\n');
      const binaryPayload = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
      writeFile(path.join(sandboxHome, 'Documents', 'payload.bin'), binaryPayload);

      // Custom user files inside ~/.claude (settings.json with user-only keys/hooks must stay byte-for-byte intact)
      writeFile(path.join(sandboxHome, '.claude', 'CLAUDE.md'), '# My personal Claude instructions\n');
      writeFile(
        path.join(sandboxHome, '.claude', 'settings.json'),
        '{\n  "theme": "dark",\n  "hooks": {\n    "PreCompact": [{ "hooks": [{ "type": "command", "command": "/usr/local/bin/my-hook" }] }]\n  }\n}\n',
      );
      writeFile(path.join(sandboxHome, '.claude', 'projects', 'my-app', 'memory.md'), 'project memory\n');
      writeFile(path.join(sandboxHome, '.claude', 'skills', '.hidden-user', 'SKILL.md'), '# hidden user skill\n');
      writeFile(path.join(sandboxHome, '.claude', 'skills', 'other-tool', 'SKILL.md'), '# third-party skill\n');
      writeFile(path.join(sandboxHome, '.claude', 'skills', 'gstack-my-notes', 'SKILL.md'), '# hand-written user skill\n');
      // Mixed Claude skill dir: valid gstack SKILL.md symlink + user's personal file -> must survive untouched
      fs.mkdirSync(path.join(sandboxHome, '.claude', 'skills', 'qa'), { recursive: true });
      fs.symlinkSync('../gstack/qa/SKILL.md', path.join(sandboxHome, '.claude', 'skills', 'qa', 'SKILL.md'));
      writeFile(path.join(sandboxHome, '.claude', 'skills', 'qa', 'personal-checklist.md'), '# my checklist\n');

      // Custom user files inside ~/.config and other host folders
      writeFile(path.join(sandboxHome, '.config', 'nvim', 'init.lua'), 'vim.opt.number = true\n');
      writeFile(path.join(sandboxHome, '.config', 'git', 'ignore'), '*.swp\n');
      writeFile(path.join(sandboxHome, '.config', 'opencode', 'config.json'), '{"model":"local"}\n');
      writeFile(path.join(sandboxHome, '.config', 'opencode', 'skills', 'my-opencode', 'SKILL.md'), '# user opencode\n');
      writeFile(path.join(sandboxHome, '.config', 'opencode', 'skills', 'gstack-personal', 'SKILL.md'), '# user gstack-prefixed\n');
      writeFile(path.join(sandboxHome, '.config', 'opencode', 'commands', 'my-cmd.md'), '# my command\n');
      writeFile(path.join(sandboxHome, '.config', 'opencode', 'commands', 'gstack-personal.md'), '# unmanaged command\n');

      writeFile(path.join(sandboxHome, '.codex', 'config.toml'), 'model = "custom"\n');
      writeFile(
        path.join(sandboxHome, '.codex', 'hooks.json'),
        '{\n  "hooks": {\n    "Stop": [{ "hooks": [{ "type": "command", "command": "/usr/local/bin/my-codex-hook" }] }]\n  }\n}\n',
      );
      writeFile(path.join(sandboxHome, '.codex', 'skills', 'my-codex', 'SKILL.md'), '# user codex\n');
      writeFile(path.join(sandboxHome, '.codex', 'skills', 'gstack-personal', 'SKILL.md'), '# user codex gstack-prefixed\n');
      writeFile(path.join(sandboxHome, '.cursor', 'rules', 'style.mdc'), '# cursor user rules\n');
      writeFile(path.join(sandboxHome, '.cursor', 'skills', 'my-cursor', 'SKILL.md'), '# user cursor\n');
      writeFile(path.join(sandboxHome, '.cursor', 'skills', 'gstack-personal', 'SKILL.md'), '# user cursor gstack-prefixed\n');
      writeFile(path.join(sandboxHome, '.factory', 'skills', 'my-factory', 'SKILL.md'), '# user factory\n');
      writeFile(path.join(sandboxHome, '.kiro', 'skills', 'my-kiro', 'SKILL.md'), '# user kiro\n');
      writeFile(path.join(sandboxHome, '.copilot', 'skills', 'my-copilot', 'SKILL.md'), '# user copilot\n');
      writeFile(path.join(sandboxHome, '.gemini', 'settings.json'), '{"theme":"auto"}\n');
      writeFile(path.join(sandboxHome, '.gemini', 'skills', 'my-gemini', 'SKILL.md'), '# user gemini\n');

      // 3. Symlinks (Case c): user relative, absolute, dangling, non-gstack /gstack/ path segment, and gstack-owned symlink to external render
      writeFile(path.join(externalDir, 'secret.txt'), 'external user secret\n');
      writeFile(path.join(externalDir, 'gstack', 'custom-skill', 'SKILL.md'), '# non-gstack dir named gstack\n');
      writeFile(path.join(externalDir, 'personal-skill', 'SKILL.md'), '# personal skill target\n');
      writeFile(path.join(externalDir, 'rendered-gstack-skill', 'SKILL.md'), genSkillMd('gstack-qa'));

      fs.symlinkSync('Documents/notes.txt', path.join(sandboxHome, 'notes-link'));
      fs.symlinkSync(path.join(externalDir, 'secret.txt'), path.join(sandboxHome, 'abs-link'));
      fs.symlinkSync('/nonexistent/sandbox-user-target', path.join(sandboxHome, 'dangling-link'));
      fs.symlinkSync(
        path.join(externalDir, 'gstack', 'custom-skill'),
        path.join(sandboxHome, '.claude', 'skills', 'my-linked-skill'),
      );
      fs.symlinkSync(
        path.join(externalDir, 'personal-skill'),
        path.join(sandboxHome, '.codex', 'skills', 'gstack-user-link'),
      );
      fs.symlinkSync(
        path.join(externalDir, 'rendered-gstack-skill'),
        path.join(sandboxHome, '.cursor', 'skills', 'gstack-owned-ext-link'),
      );

      // 4. Project git repo with both owned gstack state/skills and tracked/unowned user files
      fs.mkdirSync(projRepo, { recursive: true });
      git(['init', '-q', '-b', 'main'], projRepo);
      git(['config', 'user.email', 'sandbox@example.com'], projRepo);
      git(['config', 'user.name', 'Sandbox'], projRepo);
      writeFile(path.join(projRepo, '.gitignore'), '.gstack/browse.json\n');
      writeFile(path.join(projRepo, 'src', 'app.ts'), 'export const answer = 42;\n');
      writeFile(path.join(projRepo, '.gstack', 'ship-policy.json'), '{"version":1}\n');
      git(['add', '.gitignore', 'src/app.ts', '.gstack/ship-policy.json'], projRepo);
      git(['commit', '-q', '-m', 'init'], projRepo);

      // Git-ignored per-project browse state (owned -> should be removed while ship-policy.json stays)
      writeFile(path.join(projRepo, '.gstack', 'browse.json'), '{"pid":999999}\n');

      // Project-local owned skills alongside user sibling skills
      const localGstack = path.join(projRepo, '.claude', 'skills', 'gstack');
      writeFile(path.join(localGstack, 'SKILL.md'), genSkillMd('gstack'));
      writeFile(path.join(localGstack, 'review', 'SKILL.md'), genSkillMd('review'));
      fs.mkdirSync(path.join(projRepo, '.claude', 'skills', 'review'), { recursive: true });
      fs.symlinkSync('../gstack/review/SKILL.md', path.join(projRepo, '.claude', 'skills', 'review', 'SKILL.md'));
      writeFile(path.join(projRepo, '.claude', 'skills', 'team-skill', 'SKILL.md'), '# team claude skill\n');
      writeFile(path.join(projRepo, '.agents', 'skills', 'gstack-review', 'SKILL.md'), genSkillMd('gstack-review'));
      writeFile(path.join(projRepo, '.agents', 'skills', 'team-agent', 'SKILL.md'), '# team agent skill\n');
      writeFile(path.join(projRepo, '.factory', 'skills', 'gstack-review', 'SKILL.md'), genSkillMd('gstack-review'));
      writeFile(path.join(projRepo, '.factory', 'skills', 'team-factory', 'SKILL.md'), '# team factory skill\n');
      writeFile(path.join(projRepo, '.cursor', 'rules', 'team.mdc'), '# team cursor rules\n');
      writeFile(path.join(projRepo, '.cursor', 'skills', 'gstack-ship', 'SKILL.md'), genSkillMd('gstack-ship'));
      writeFile(path.join(projRepo, '.cursor', 'skills', 'team-cursor', 'SKILL.md'), '# team cursor skill\n');
    });

    afterEach(() => {
      fs.rmSync(outerTmp, { recursive: true, force: true });
    });

    test('(a)(c)(f) full before/after inventory: removes all owned previewed items and leaves every unowned file, dotfile, dir, and symlink byte-for-byte intact', () => {
      const before = snapshotTree(sandboxRoot);
      const r = runUninstall([], { input: 'y\n' });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain('gstack uninstalled.');

      const previewedAbs = parsePreviewTargets(r.stdout);
      expect(previewedAbs.length).toBeGreaterThanOrEqual(15);

      // Every explicitly owned root we planted must appear in the preview AND be removed.
      const expectedOwnedAbs = [
        installRoot,
        path.join(sandboxHome, '.claude', 'skills', 'review'),
        path.join(sandboxHome, '.claude', 'skills', 'gstack-ship'),
        path.join(sandboxHome, '.claude', 'skills', '_gstack-command'),
        path.join(sandboxHome, '.codex', 'skills', 'gstack'),
        path.join(sandboxHome, '.codex', 'skills', 'gstack-review'),
        path.join(sandboxHome, '.cursor', 'skills', 'gstack-review'),
        path.join(sandboxHome, '.cursor', 'skills', 'gstack-owned-ext-link'),
        path.join(sandboxHome, '.factory', 'skills', 'gstack-review'),
        path.join(sandboxHome, '.kiro', 'skills', 'gstack-review'),
        path.join(sandboxHome, '.config', 'opencode', 'skills', 'gstack-review'),
        path.join(sandboxHome, '.config', 'opencode', 'commands', 'gstack-review.md'),
        path.join(sandboxHome, '.copilot', 'skills', 'gstack-review'),
        path.join(sandboxHome, '.gemini', 'skills', 'gstack-review'),
        path.join(sandboxHome, '.gemini', 'antigravity-cli', 'skills', 'gstack-review'),
        path.join(sandboxHome, '.gstack'),
        path.join(projRepo, '.claude', 'skills', 'gstack'),
        path.join(projRepo, '.claude', 'skills', 'review'),
        path.join(projRepo, '.agents', 'skills', 'gstack-review'),
        path.join(projRepo, '.factory', 'skills', 'gstack-review'),
        path.join(projRepo, '.cursor', 'skills', 'gstack-ship'),
        path.join(projRepo, '.gstack'),
      ];
      const expectedOwnedRel = new Set(expectedOwnedAbs.map(relOf));
      const previewedRel = new Set(previewedAbs.filter(p => p.startsWith(sandboxRoot)).map(relOf));

      // Preview parity: previewed sandbox targets match the expected owned set exactly (zero unowned previews).
      expect([...previewedRel].sort()).toEqual([...expectedOwnedRel].sort());

      const after = snapshotTree(sandboxRoot);
      const diff = diffInventories(before, after);

      // Zero unexpected additions and zero byte/symlink mutations anywhere in the sandbox.
      expect(diff.added).toEqual([]);
      expect(diff.changed).toEqual([]);

      // Every single removed path must be inside one of the explicitly previewed owned targets
      // (and never the tracked repo/.gstack/ship-policy.json).
      const allowedRemovalRoots = [...previewedRel];
      const outsideOwned = diff.removed.filter(
        rel => !allowedRemovalRoots.some(root => rel === root || rel.startsWith(root + '/')),
      );
      expect(outsideOwned).toEqual([]);

      // Positive control (f): every owned target (except repo/.gstack which holds tracked ship-policy.json) is gone,
      // and git-ignored repo/.gstack/browse.json is gone while tracked repo/.gstack/ship-policy.json survives.
      for (const abs of expectedOwnedAbs) {
        if (abs === path.join(projRepo, '.gstack')) continue;
        expect(fs.existsSync(abs) || after.has(relOf(abs)), `expected removed: ${relOf(abs)}`).toBe(false);
      }
      expect(after.has(relOf(path.join(projRepo, '.gstack', 'browse.json')))).toBe(false);
      expect(after.get(relOf(path.join(projRepo, '.gstack', 'ship-policy.json')))).toEqual(
        before.get(relOf(path.join(projRepo, '.gstack', 'ship-policy.json'))),
      );

      // External target of the unlinked gstack-owned symlink must stay byte-for-byte intact (Case c).
      expect(after.get(relOf(path.join(externalDir, 'rendered-gstack-skill', 'SKILL.md')))).toEqual(
        before.get(relOf(path.join(externalDir, 'rendered-gstack-skill', 'SKILL.md'))),
      );
    }, 30_000);

    test('(b)(e) nested kept state root refuses before first mutation with zero filesystem diff; external kept root positive control succeeds', () => {
      // Plant a kept state root nested inside repo/.gstack/kept-state
      const nestedKept = path.join(projRepo, '.gstack', 'kept-state');
      writeFile(path.join(nestedKept, 'checkpoints', 'cp1.md'), 'important checkpoint bytes\n');

      for (const mode of ['force', 'interactive'] as const) {
        const before = snapshotTree(sandboxRoot);
        const r =
          mode === 'force'
            ? runUninstall(['--force'], { env: { GSTACK_HOME: nestedKept } })
            : runUninstall([], { env: { GSTACK_HOME: nestedKept }, input: 'y\n' });

        expect(r.status, r.stderr).toBe(2);
        expect(r.stderr).toContain('refusing to delete');
        expect(r.stderr).toContain(nestedKept);

        // Full tree inventory must be 100% unchanged (atomicity / zero partial writes before refusal).
        const after = snapshotTree(sandboxRoot);
        expect(diffInventories(before, after)).toEqual({ removed: [], added: [], changed: [] });
      }

      // Remove nested kept dir and verify external kept GSTACK_HOME allows uninstall while preserving external state bytes.
      fs.rmSync(nestedKept, { recursive: true, force: true });
      const externalKept = path.join(externalDir, 'kept-state-root');
      writeFile(path.join(externalKept, 'checkpoints', 'cp2.md'), 'external checkpoint bytes\n');

      const beforeExt = snapshotTree(sandboxRoot);
      const extRes = runUninstall(['--force'], { env: { GSTACK_HOME: externalKept } });
      expect(extRes.status, extRes.stderr).toBe(0);
      expect(extRes.stderr).toContain('left in place:');
      expect(extRes.stderr).toContain(externalKept);

      const afterExt = snapshotTree(sandboxRoot);
      const diffExt = diffInventories(beforeExt, afterExt);
      expect(diffExt.added).toEqual([]);
      expect(diffExt.changed).toEqual([]);
      expect(afterExt.get(relOf(path.join(externalKept, 'checkpoints', 'cp2.md')))).toEqual(
        beforeExt.get(relOf(path.join(externalKept, 'checkpoints', 'cp2.md'))),
      );
      expect(fs.existsSync(installRoot)).toBe(false);
      expect(fs.existsSync(path.join(sandboxHome, '.gstack'))).toBe(false);
    }, 30_000);

    test('(d)(e) user edits to previewed files after confirmation prompt cause refusal (exit 2) before any mutation', async () => {
      const scenarios: Array<{
        name: string;
        mutate: () => { editedPath: string; expectedContent: string };
      }> = [
        {
          name: 'editing a previewed bannered host SKILL.md while keeping its AUTO-GENERATED banner',
          mutate: () => {
            const target = path.join(sandboxHome, '.cursor', 'skills', 'gstack-review', 'SKILL.md');
            const updated = genSkillMd('gstack-review') + '\n# User custom edit added after preview\n';
            fs.writeFileSync(target, updated);
            return { editedPath: target, expectedContent: updated };
          },
        },
        {
          name: 'editing a previewed managed OpenCode command while keeping its marker',
          mutate: () => {
            const target = path.join(sandboxHome, '.config', 'opencode', 'commands', 'gstack-review.md');
            const updated = '<!-- gstack-managed command -->\n# Review\nCustom user note added after preview\n';
            fs.writeFileSync(target, updated);
            return { editedPath: target, expectedContent: updated };
          },
        },
        {
          name: 'dropping a personal file inside the previewed non-git global ~/.claude/skills/gstack directory',
          mutate: () => {
            const target = path.join(installRoot, 'personal-notes.md');
            const updated = '# Personal notes saved after preview\n';
            fs.writeFileSync(target, updated);
            return { editedPath: target, expectedContent: updated };
          },
        },
      ];

      for (const scenario of scenarios) {
        let afterEditSnap: Inventory | null = null;
        let mutatedInfo: { editedPath: string; expectedContent: string } | null = null;

        const child = spawn('bash', [UNINSTALL], {
          cwd: projRepo,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: sandboxEnv(),
        });
        let stdout = '';
        let stderr = '';
        child.stderr.on('data', d => { stderr += d; });
        child.stdout.on('data', d => {
          stdout += d;
          if (stdout.includes('Continue? [y/N]') && !child.stdin.writableEnded) {
            mutatedInfo = scenario.mutate();
            afterEditSnap = snapshotTree(sandboxRoot);
            child.stdin.end('y\n');
          }
        });
        const status = await new Promise<number | null>(resolve => child.on('close', resolve));

        expect(status, `${scenario.name}: stderr=${stderr}`).toBe(2);
        expect(stderr, scenario.name).toContain('refusing to delete');
        expect(stderr, scenario.name).toContain('nothing was removed');
        expect(afterEditSnap).not.toBeNull();
        expect(mutatedInfo).not.toBeNull();

        // Atomicity check (e): ZERO mutations anywhere in the entire sandbox after the post-preview edit.
        const finalSnap = snapshotTree(sandboxRoot);
        expect(diffInventories(afterEditSnap!, finalSnap), scenario.name).toEqual({
          removed: [],
          added: [],
          changed: [],
        });
        expect(fs.readFileSync(mutatedInfo!.editedPath, 'utf-8')).toBe(mutatedInfo!.expectedContent);

        // Restore clean fixture state before the next sub-scenario.
        if (mutatedInfo!.editedPath === path.join(installRoot, 'personal-notes.md')) {
          fs.rmSync(mutatedInfo!.editedPath, { force: true });
        } else if (mutatedInfo!.editedPath.endsWith('gstack-review.md')) {
          writeFile(mutatedInfo!.editedPath, '<!-- gstack-managed command -->\n# Review\n');
        } else {
          writeFile(mutatedInfo!.editedPath, genSkillMd('gstack-review'));
        }
      }
    }, 60_000);

    test('vendored self-rooted and ambiguous-ownership installs preserve personal files byte-for-byte while genuinely owned installs are removed', () => {
      // Case 1: project-local vendored .claude/skills/gstack where GSTACK_DIR resolves to that same
      // vendored directory (and .source-path points to itself) containing MY-PERSONAL-NOTES.md.
      const localVendored = path.join(projRepo, '.claude', 'skills', 'gstack');
      writeFile(path.join(localVendored, 'VERSION'), '1.0.0\n');
      writeFile(path.join(localVendored, 'setup'), '#!/usr/bin/env bash\n');
      writeFile(path.join(localVendored, 'bin', 'gstack-relink'), '#!/usr/bin/env bash\n');
      writeFile(path.join(localVendored, 'SKILL.md'), genSkillMd('gstack'));
      writeFile(path.join(localVendored, '.source-path'), localVendored + '\n');
      const localPersonal = path.join(localVendored, 'MY-PERSONAL-NOTES.md');
      writeFile(localPersonal, '# my personal notes inside vendored gstack\n');

      // Ambiguous ownership: vendored Codex root with self-referential .source-path and personal notes.
      const ambiguousCodex = path.join(sandboxHome, '.codex', 'skills', 'gstack');
      writeFile(path.join(ambiguousCodex, 'VERSION'), '1.0.0\n');
      writeFile(path.join(ambiguousCodex, 'setup'), '#!/usr/bin/env bash\n');
      writeFile(path.join(ambiguousCodex, 'bin', 'gstack-relink'), '#!/usr/bin/env bash\n');
      writeFile(path.join(ambiguousCodex, 'SKILL.md'), genSkillMd('gstack'));
      writeFile(path.join(ambiguousCodex, '.source-path'), ambiguousCodex + '\n');
      const codexPersonal = path.join(ambiguousCodex, 'MY-PERSONAL-NOTES.md');
      writeFile(codexPersonal, '# personal notes inside vendored codex root\n');

      // Positive control: clean vendored Cursor root pointing to independent installRoot IS cleanly removed.
      const cleanVendoredCursor = path.join(sandboxHome, '.cursor', 'skills', 'gstack');
      writeFile(path.join(cleanVendoredCursor, 'VERSION'), '1.0.0\n');
      writeFile(path.join(cleanVendoredCursor, 'setup'), '#!/usr/bin/env bash\n');
      writeFile(path.join(cleanVendoredCursor, 'bin', 'gstack-relink'), '#!/usr/bin/env bash\n');
      writeFile(path.join(cleanVendoredCursor, 'SKILL.md'), genSkillMd('gstack'));
      writeFile(path.join(cleanVendoredCursor, '.source-path'), installRoot + '\n');

      const rLocal = runUninstall(['--force'], { env: { GSTACK_DIR: localVendored } });
      expect(rLocal.status, rLocal.stderr).toBe(0);
      expect(fs.existsSync(localPersonal)).toBe(true);
      expect(fs.readFileSync(localPersonal, 'utf-8')).toBe('# my personal notes inside vendored gstack\n');
      expect(fs.existsSync(codexPersonal)).toBe(true);
      expect(fs.readFileSync(codexPersonal, 'utf-8')).toBe('# personal notes inside vendored codex root\n');
      expect(rLocal.stderr).toContain('left in place');
      expect(rLocal.stderr).toContain(localVendored);
      expect(rLocal.stderr).toContain(ambiguousCodex);
      // Positive control: genuinely owned clean vendored install with independent source IS removed.
      expect(fs.existsSync(cleanVendoredCursor)).toBe(false);

      // Case 2: global non-git vendored ~/.claude/skills/gstack where GSTACK_DIR == ~/.claude/skills/gstack
      // containing MY-PERSONAL-NOTES.md MUST ALSO survive byte-for-byte.
      const globalPersonal = path.join(installRoot, 'MY-PERSONAL-NOTES.md');
      writeFile(path.join(installRoot, 'VERSION'), '1.0.0\n');
      writeFile(path.join(installRoot, 'setup'), '#!/usr/bin/env bash\n');
      writeFile(path.join(installRoot, 'bin', 'gstack-relink'), '#!/usr/bin/env bash\n');
      writeFile(path.join(installRoot, 'SKILL.md'), genSkillMd('gstack'));
      writeFile(globalPersonal, '# global vendored personal notes\n');

      // Run from sandboxHome (outside projRepo) where nothing else remains to remove: keeping installRoot exits 2 with zero misleading success.
      const rGlobal = runUninstall(['--force'], { cwd: sandboxHome, env: { GSTACK_DIR: installRoot } });
      expect(rGlobal.status, rGlobal.stderr).toBe(2);
      expect(rGlobal.stdout).not.toContain('gstack uninstalled.');
      expect(rGlobal.stdout).toContain('gstack install kept');
      expect(rGlobal.stderr).toContain('was kept');
      expect(rGlobal.stderr).toContain(installRoot);
      expect(fs.existsSync(globalPersonal)).toBe(true);
      expect(fs.readFileSync(globalPersonal, 'utf-8')).toBe('# global vendored personal notes\n');
    }, 30_000);

    test('full non-git vendored-global archive install never reports full uninstall and exits 2 when nothing else is removed, while clean pushed git-clone removes cleanly', () => {
      // Unpack a real non-git copy of tracked repository files (simulating tarball / git archive install without .git)
      fs.rmSync(installRoot, { recursive: true, force: true });
      fs.mkdirSync(installRoot, { recursive: true });
      const archive = spawnSync('git', ['archive', 'HEAD', 'VERSION', 'setup', 'bin/gstack-relink', 'SKILL.md', 'README.md'], {
        cwd: ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
      });
      expect(archive.status, archive.stderr?.toString('utf-8')).toBe(0);
      const untar = spawnSync('tar', ['-xf', '-', '-C', installRoot], {
        input: archive.stdout,
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 30_000,
      });
      expect(untar.status, untar.stderr?.toString('utf-8')).toBe(0);

      // Run 1: other gstack state/skills exist -> partial uninstall cleans them, keeps installRoot, never claims 'gstack uninstalled.'
      const rPartial = runUninstall(['--force'], { env: { GSTACK_DIR: installRoot } });
      expect(rPartial.status, rPartial.stderr).toBe(0);
      expect(rPartial.stdout).not.toContain('gstack uninstalled.');
      expect(rPartial.stdout).toContain('gstack partially uninstalled');
      expect(rPartial.stderr).toContain('was kept');
      expect(rPartial.stderr).toContain(installRoot);
      expect(fs.existsSync(path.join(installRoot, 'README.md'))).toBe(true);

      // Run 2 (from sandboxHome): only the non-git vendored-global install remains -> refuses with exit 2 (never 'Nothing to remove' or 'gstack uninstalled.').
      const rOnly = runUninstall(['--force'], { cwd: sandboxHome, env: { GSTACK_DIR: installRoot } });
      expect(rOnly.status, rOnly.stderr).toBe(2);
      expect(rOnly.stdout).not.toContain('gstack uninstalled.');
      expect(rOnly.stdout).not.toContain('Nothing to remove');
      expect(rOnly.stdout).toContain('gstack install kept');
      expect(rOnly.stderr).toContain('was kept');
      expect(fs.existsSync(path.join(installRoot, 'README.md'))).toBe(true);

      // Positive control: a clean, pushed git-clone global install removes cleanly with exit 0 and 'gstack uninstalled.'.
      const bareRemote = path.join(outerTmp, 'gstack-origin.git');
      fs.mkdirSync(bareRemote, { recursive: true });
      git(['init', '-q', '--bare'], bareRemote);
      git(['init', '-q', '-b', 'main'], installRoot);
      git(['config', 'user.email', 'sandbox@example.com'], installRoot);
      git(['config', 'user.name', 'Sandbox'], installRoot);
      git(['add', '-A'], installRoot);
      git(['commit', '-q', '-m', 'clean gstack clone'], installRoot);
      git(['remote', 'add', 'origin', bareRemote], installRoot);
      git(['push', '-q', '-u', 'origin', 'main'], installRoot);

      const rClone = runUninstall(['--force'], { cwd: sandboxHome, env: { GSTACK_DIR: installRoot } });
      expect(rClone.status, rClone.stderr).toBe(0);
      expect(rClone.stdout).toContain('gstack uninstalled.');
      expect(fs.existsSync(installRoot)).toBe(false);
    }, 30_000);

    test('concurrent writes to volatile ~/.gstack analytics or sessions during preview do not block uninstall', async () => {
      const env = sandboxEnv();
      const child = spawn('bash', [UNINSTALL], {
        cwd: projRepo,
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
      });
      let stdout = '';
      let stderr = '';
      let answered = false;
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf-8');
        if (!answered && stdout.includes('Continue? [y/N]')) {
          answered = true;
          writeFile(path.join(sandboxHome, '.gstack', 'analytics', 'skill-usage.jsonl'), '{"skill":"ship"}\n');
          writeFile(path.join(sandboxHome, '.gstack', 'sessions', '99999'), '99999\n');
          child.stdin.end('y\n');
        }
      });
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf-8'); });
      const status = await new Promise<number | null>(resolve => child.on('close', resolve));

      expect(status, 'stderr=' + stderr).toBe(0);
      expect(stdout).toContain('gstack uninstalled.');
      expect(fs.existsSync(path.join(sandboxHome, '.gstack'))).toBe(false);
    }, 30_000);

    test('interactive post-preview snapshot verification fails closed (exit 2) when sort or hashing fails', async () => {
      const targetSkill = path.join(sandboxHome, '.cursor', 'skills', 'gstack-review', 'SKILL.md');
      const beforeText = fs.readFileSync(targetSkill, 'utf-8');

      const shimDir = path.join(outerTmp, 'shim-bin');
      fs.mkdirSync(shimDir, { recursive: true });
      const sortShim = path.join(shimDir, 'sort');
      fs.writeFileSync(sortShim, '#!/usr/bin/env bash\nexit 2\n');
      fs.chmodSync(sortShim, 0o755);

      const env = sandboxEnv({ PATH: shimDir + ':' + (process.env.PATH ?? '') });
      const child = spawn('bash', [UNINSTALL], {
        cwd: projRepo,
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
      });
      let stdout = '';
      let stderr = '';
      let answered = false;
      let afterEditSnap: Inventory | null = null;
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf-8');
        if (!answered && stdout.includes('Continue? [y/N]')) {
          answered = true;
          writeFile(targetSkill, beforeText + '\n# edited while sort broken\n');
          afterEditSnap = snapshotTree(sandboxRoot);
          child.stdin.end('y\n');
        }
      });
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf-8'); });
      const status = await new Promise<number | null>(resolve => child.on('close', resolve));

      expect(status, 'stderr=' + stderr).toBe(2);
      expect(stderr).toContain('could not verify target contents');
      expect(afterEditSnap).not.toBeNull();
      expect(diffInventories(afterEditSnap!, snapshotTree(sandboxRoot))).toEqual({
        removed: [],
        added: [],
        changed: [],
      });
      expect(fs.readFileSync(targetSkill, 'utf-8')).toBe(beforeText + '\n# edited while sort broken\n');
    }, 30_000);

    test('failing find under --force --keep-state keeps personal files in global non-git root and host skill dirs', () => {
      const globalNotes = path.join(installRoot, 'MY-PERSONAL-NOTES.md');
      writeFile(globalNotes, '# must survive when find fails\n');
      const cursorPersonal = path.join(sandboxHome, '.cursor', 'skills', 'gstack-review', 'personal-secret.md');
      writeFile(cursorPersonal, '# personal file inside host skill dir\n');

      const findShimDir = path.join(outerTmp, 'find-shim-keep-state');
      fs.mkdirSync(findShimDir, { recursive: true });
      const findShim = path.join(findShimDir, 'find');
      fs.writeFileSync(findShim, '#!/usr/bin/env bash\nexit 1\n');
      fs.chmodSync(findShim, 0o755);

      const r = runUninstall(['--force', '--keep-state'], {
        env: { PATH: findShimDir + ':' + (process.env.PATH ?? ''), GSTACK_DIR: installRoot },
      });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).not.toContain('gstack uninstalled.');
      expect(r.stderr).toContain('was kept');
      expect(fs.existsSync(globalNotes)).toBe(true);
      expect(fs.readFileSync(globalNotes, 'utf-8')).toBe('# must survive when find fails\n');
      expect(fs.existsSync(cursorPersonal)).toBe(true);
      expect(fs.readFileSync(cursorPersonal, 'utf-8')).toBe('# personal file inside host skill dir\n');
    }, 30_000);

    test('failing find under --force fails closed across nested git, worktree, and .gstack repo safety gates', () => {
      const findShimDir = path.join(outerTmp, 'find-shim-gates');
      fs.mkdirSync(findShimDir, { recursive: true });
      const findShim = path.join(findShimDir, 'find');
      fs.writeFileSync(findShim, '#!/usr/bin/env bash\nexit 1\n');
      fs.chmodSync(findShim, 0o755);
      const env = { PATH: findShimDir + ':' + (process.env.PATH ?? ''), GSTACK_DIR: installRoot };

      // 1. Dirty git-clone under ~/.claude/skills/gstack and nested repo inside ~/.gstack must refuse (exit 2).
      const dirtyNote = path.join(installRoot, 'dirty-uncommitted.txt');
      writeFile(dirtyNote, 'uncommitted work\n');
      git(['init', '-q'], installRoot);
      const nestedRepo = path.join(sandboxHome, '.gstack', 'user-repo');
      writeFile(path.join(nestedRepo, 'work.txt'), 'unpushed\n');
      git(['init', '-q'], nestedRepo);
      git(['config', 'user.email', 'test@example.com'], nestedRepo);
      git(['config', 'user.name', 'Test'], nestedRepo);
      git(['add', 'work.txt'], nestedRepo);
      git(['commit', '-q', '-m', 'local'], nestedRepo);

      // 2. Dirty locked worktree under .gstack-worktrees/ must refuse (exit 2) before touching worktrees.
      const wtDir = path.join(projRepo, '.gstack-worktrees', 'lane-important');
      fs.mkdirSync(path.dirname(wtDir), { recursive: true });
      git(['worktree', 'add', '-q', '-b', 'lane-important', wtDir], projRepo);
      git(['worktree', 'lock', wtDir], projRepo);
      writeFile(path.join(wtDir, 'draft.txt'), 'unsaved draft\n');

      const rRefuse = runUninstall(['--force'], { env });
      expect(rRefuse.status, rRefuse.stderr).toBe(2);
      expect(rRefuse.stderr).toContain('find could not scan');
      expect(fs.existsSync(dirtyNote)).toBe(true);
      expect(fs.existsSync(path.join(nestedRepo, 'work.txt'))).toBe(true);
      expect(fs.existsSync(path.join(wtDir, 'draft.txt'))).toBe(true);

      // 3. _check_deletion_targets nested-git scan must also refuse independently when no worktree exists.
      git(['worktree', 'unlock', wtDir], projRepo);
      git(['worktree', 'remove', '--force', wtDir], projRepo);
      fs.rmSync(path.join(projRepo, '.gstack-worktrees'), { recursive: true, force: true });
      const rDelTarget = runUninstall(['--force'], { env });
      expect(rDelTarget.status, rDelTarget.stderr).toBe(2);
      expect(rDelTarget.stderr).toContain('find could not scan it for nested git repositories');
      expect(fs.existsSync(dirtyNote)).toBe(true);
      expect(fs.existsSync(path.join(nestedRepo, 'work.txt'))).toBe(true);

      // 4. _remove_project_dir must keep an untracked standalone projRepo/.gstack/.git repo when find fails.
      git(['rm', '-q', '--cached', '-r', '.gstack'], projRepo);
      git(['commit', '-q', '-m', 'untrack .gstack'], projRepo);
      const projGstackRepo = path.join(projRepo, '.gstack');
      writeFile(path.join(projGstackRepo, 'precious.txt'), 'standalone repo\n');
      git(['init', '-q'], projGstackRepo);
      git(['config', 'user.email', 'test@example.com'], projGstackRepo);
      git(['config', 'user.name', 'Test'], projGstackRepo);
      git(['add', 'precious.txt'], projGstackRepo);
      git(['commit', '-q', '-m', 'standalone'], projGstackRepo);
      // Remove installRoot and ~/.gstack so only proj_state reaches _remove_project_dir.
      fs.rmSync(installRoot, { recursive: true, force: true });
      fs.rmSync(path.join(sandboxHome, '.gstack'), { recursive: true, force: true });
      const rProjRm = runUninstall(['--force'], { env });
      expect(rProjRm.status, rProjRm.stderr).toBe(0);
      expect(rProjRm.stderr).toContain('find could not scan it for nested git repositories');
      expect(fs.existsSync(path.join(projGstackRepo, 'precious.txt'))).toBe(true);
    }, 30_000);

    test('failing find refuses with exit 2 in _check_project_keep when cwd is inside git-clone installRoot with .gstack/', () => {
      git(['init', '-q'], installRoot);
      const inInstallGstack = path.join(installRoot, '.gstack', 'nested-note.txt');
      writeFile(inInstallGstack, 'keep me\n');

      const findShimDir = path.join(outerTmp, 'find-shim-in-install');
      fs.mkdirSync(findShimDir, { recursive: true });
      const findShim = path.join(findShimDir, 'find');
      fs.writeFileSync(findShim, '#!/usr/bin/env bash\nexit 1\n');
      fs.chmodSync(findShim, 0o755);

      const r = runUninstall(['--force'], {
        cwd: installRoot,
        env: { PATH: findShimDir + ':' + (process.env.PATH ?? ''), GSTACK_DIR: installRoot },
      });
      expect(r.status, r.stderr).toBe(2);
      expect(r.stderr).toContain('find could not scan');
      expect(r.stderr).toContain('.gstack/');
      expect(fs.existsSync(inInstallGstack)).toBe(true);
      expect(fs.readFileSync(inInstallGstack, 'utf-8')).toBe('keep me\n');
    }, 30_000);

    test('copy-mode Claude skill hardlink to installRoot survives via -ef guard without sibling personal files', () => {
      const copySkill = path.join(sandboxHome, '.claude', 'skills', 'qa');
      fs.rmSync(copySkill, { recursive: true, force: true });
      const srcQa = path.join(installRoot, 'qa');
      const sharedNote = path.join(srcQa, 'shared-personal.md');
      writeFile(sharedNote, '# hardlinked personal note\n');
      // Regular generated SKILL.md (not symlink) + hardlinked non-banner file -> exercises copy-mode -ef guard.
      writeFile(path.join(copySkill, 'SKILL.md'), genSkillMd('qa'));
      const linkedNote = path.join(copySkill, 'shared-personal.md');
      fs.linkSync(sharedNote, linkedNote);
      expect(fs.lstatSync(path.join(copySkill, 'SKILL.md')).isSymbolicLink()).toBe(false);

      const rLink = runUninstall(['--force']);
      expect(rLink.status, rLink.stderr).toBe(0);
      expect(fs.existsSync(linkedNote)).toBe(true);
      expect(fs.readFileSync(linkedNote, 'utf-8')).toBe('# hardlinked personal note\n');
    }, 30_000);

    test('post-preview chmod 000 inside ~/.gstack fails closed with exit 2 and deletes nothing', async () => {
      const freshCursor = path.join(sandboxHome, '.cursor', 'skills', 'gstack-review', 'SKILL.md');
      const stateConfig = path.join(sandboxHome, '.gstack', 'config.json');
      writeFile(stateConfig, '{"telemetry":"off"}\n');
      const childChmod = spawn('bash', [UNINSTALL], {
        cwd: projRepo,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: sandboxEnv(),
      });
      let outChmod = '';
      let errChmod = '';
      let sentChmod = false;
      childChmod.stdout.on('data', (chunk: Buffer) => {
        outChmod += chunk.toString('utf-8');
        if (!sentChmod && outChmod.includes('Continue? [y/N]')) {
          sentChmod = true;
          fs.chmodSync(stateConfig, 0o000);
          childChmod.stdin.end('y\n');
        }
      });
      childChmod.stderr.on('data', (chunk: Buffer) => { errChmod += chunk.toString('utf-8'); });
      const stChmod = await new Promise<number | null>(resolve => childChmod.on('close', resolve));
      fs.chmodSync(stateConfig, 0o644);
      expect(stChmod, 'stderr=' + errChmod).toBe(2);
      expect(errChmod).toContain('could not verify target contents after the preview');
      expect(fs.existsSync(freshCursor)).toBe(true);
    }, 30_000);

    test('volatile browse daemon log flush inside .gstack/ during interactive prompt succeeds', async () => {
      const freshCursor = path.join(sandboxHome, '.cursor', 'skills', 'gstack-review', 'SKILL.md');
      const browseLog = path.join(projRepo, '.gstack', 'browse-console.log');
      writeFile(browseLog, 'boot\n');
      const childBrowse = spawn('bash', [UNINSTALL], {
        cwd: projRepo,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: sandboxEnv(),
      });
      let outBrowse = '';
      let errBrowse = '';
      let sentBrowse = false;
      childBrowse.stdout.on('data', (chunk: Buffer) => {
        outBrowse += chunk.toString('utf-8');
        if (!sentBrowse && outBrowse.includes('Continue? [y/N]')) {
          sentBrowse = true;
          fs.appendFileSync(browseLog, '1s daemon flush\n');
          childBrowse.stdin.end('y\n');
        }
      });
      childBrowse.stderr.on('data', (chunk: Buffer) => { errBrowse += chunk.toString('utf-8'); });
      const stBrowse = await new Promise<number | null>(resolve => childBrowse.on('close', resolve));
      expect(stBrowse, 'stderr=' + errBrowse).toBe(0);
      expect(fs.existsSync(freshCursor)).toBe(false);
    }, 30_000);

    test('kept non-git global install with only kept planned proj_state exits 2 without unbound REMOVED', () => {
      // Create a fresh minimal sandbox home with only a non-git vendored installRoot containing a personal file
      // (no settings.json, no other host skills/state) and a clean repo whose untracked .gstack/ holds its own
      // clean pushed git repo (planned as proj_state, kept by _remove_project_dir).
      const minHome = path.join(outerTmp, 'min-home');
      const minInstall = path.join(minHome, '.claude', 'skills', 'gstack');
      writeFile(path.join(minInstall, 'VERSION'), '1.0.0\n');
      writeFile(path.join(minInstall, 'setup'), '#!/usr/bin/env bash\n');
      writeFile(path.join(minInstall, 'bin', 'gstack-relink'), '#!/usr/bin/env bash\n');
      writeFile(path.join(minInstall, 'SKILL.md'), genSkillMd('gstack'));
      writeFile(path.join(minInstall, 'MY-PERSONAL-NOTES.md'), '# keep me\n');

      const minRepo = path.join(outerTmp, 'min-repo');
      fs.mkdirSync(minRepo, { recursive: true });
      git(['init', '-q', '-b', 'main'], minRepo);
      git(['config', 'user.email', 'sandbox@example.com'], minRepo);
      git(['config', 'user.name', 'Sandbox'], minRepo);
      writeFile(path.join(minRepo, 'README.md'), 'seed\n');
      git(['add', 'README.md'], minRepo);
      git(['commit', '-q', '-m', 'seed'], minRepo);

      const nestedRemote = path.join(outerTmp, 'nested-remote.git');
      fs.mkdirSync(nestedRemote, { recursive: true });
      git(['init', '-q', '--bare'], nestedRemote);
      const nestedGstack = path.join(minRepo, '.gstack');
      fs.mkdirSync(nestedGstack, { recursive: true });
      git(['init', '-q', '-b', 'main'], nestedGstack);
      git(['config', 'user.email', 'sandbox@example.com'], nestedGstack);
      git(['config', 'user.name', 'Sandbox'], nestedGstack);
      writeFile(path.join(nestedGstack, 'note.md'), 'nested repo\n');
      git(['add', 'note.md'], nestedGstack);
      git(['commit', '-q', '-m', 'nested'], nestedGstack);
      git(['remote', 'add', 'origin', nestedRemote], nestedGstack);
      git(['push', '-q', '-u', 'origin', 'main'], nestedGstack);

      const r = runUninstall(['--force'], {
        cwd: minRepo,
        env: { HOME: minHome, GSTACK_DIR: minInstall },
      });
      expect(r.status, r.stderr).toBe(2);
      expect(r.stdout).toContain('gstack install kept');
      expect(r.stdout).not.toContain('Removed:');
      expect(r.stdout).not.toContain('gstack uninstalled.');
      expect(r.stderr).not.toContain('unbound variable');
      expect(fs.existsSync(path.join(minInstall, 'MY-PERSONAL-NOTES.md'))).toBe(true);
      expect(fs.existsSync(path.join(nestedGstack, 'note.md'))).toBe(true);
    }, 30_000);
  },
);
