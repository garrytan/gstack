/**
 * Claude Code installer plugin (P9): deterministic schema & directory checks,
 * SessionStart hook behavior, and D1 state-root pinning parity between plugin
 * sessions and plain CLI runs.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveStateRoot } from '../lib/state-root';

const ROOT = path.resolve(import.meta.dir, '..');
const MARKETPLACE_PATH = path.join(ROOT, '.claude-plugin', 'marketplace.json');
const PLUGIN_DIR = path.join(ROOT, 'plugins', 'gstack');
const PLUGIN_MANIFEST_PATH = path.join(PLUGIN_DIR, '.claude-plugin', 'plugin.json');
const HOOKS_JSON_PATH = path.join(PLUGIN_DIR, 'hooks', 'hooks.json');
const SESSION_START_SCRIPT = path.join(PLUGIN_DIR, 'scripts', 'session-start.sh');
const SETUP_CMD_PATH = path.join(PLUGIN_DIR, 'commands', 'gstack-setup.md');
const PLUGIN_README_PATH = path.join(PLUGIN_DIR, 'README.md');
const PLUGIN_LICENSE_PATH = path.join(PLUGIN_DIR, 'LICENSE');
const PLUGIN_ICON_PATH = path.join(PLUGIN_DIR, 'assets', 'icon.png');

const BASH = Bun.which('bash');
const CLAUDE_BIN = process.env.GSTACK_CLAUDE_PLUGIN_VALIDATE_BIN || Bun.which('claude');

const RESERVED_MARKETPLACE_NAMES = new Set([
  'claude-code-marketplace',
  'claude-code-plugins',
  'claude-plugins-official',
  'anthropic-marketplace',
  'anthropic-plugins',
  'agent-skills',
  'anthropic-agent-skills',
  'life-sciences',
  'knowledge-work-plugins',
  'claude-for-legal',
  'claude-for-financial-services',
  'financial-services-plugins',
  'first-party-plugins',
  'claude-tag-plugins',
  'claude-community',
  'claude-plugins-community',
  'healthcare',
  'anthropic-plugin-directory',
  'claude-plugin-directory',
  'inline',
  'skills-dir',
  'synced',
  'org',
  'org-provisioned',
  'unknown',
]);

const ALLOWED_MARKETPLACE_KEYS = new Set([
  '$schema', 'name', 'version', 'description', 'owner', 'plugins',
  'forceRemoveDeletedPlugins', 'metadata', 'allowCrossMarketplaceDependenciesOn',
]);

const ALLOWED_PLUGIN_MANIFEST_KEYS = new Set([
  '$schema', 'name', 'displayName', 'version', 'description', 'author',
  'homepage', 'repository', 'license', 'keywords', 'dependencies',
  'hooks', 'commands', 'agents', 'skills', 'outputStyles', 'themes',
  'channels', 'mcpServers', 'lspServers', 'monitors', 'settings',
  'userConfig', 'defaultEnabled', 'metadata', 'icon', 'documentationUrl',
  'supportUrl', 'privacyPolicyUrl', 'termsOfServiceUrl', 'experimental',
]);

const ALLOWED_MARKETPLACE_ENTRY_KEYS = new Set([
  ...ALLOWED_PLUGIN_MANIFEST_KEYS,
  'source', 'category', 'tags', 'strict', 'relevance', 'engines', 'headers', 'headersHelper',
]);

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

function stripFencedCode(md: string): string {
  return md.replace(/^```[\s\S]*?^```$/gm, '');
}

function toPosixPath(p: string): string {
  return p.split(path.sep).join('/');
}

function seedInstallDir(
  installDir: string,
  opts: { withBrowse?: 'posix' | 'windows' | 'none'; withSkillStart?: boolean; withPaths?: boolean; spyLog?: string } = {},
): void {
  const { withBrowse = 'posix', withSkillStart = true, withPaths = true, spyLog } = opts;
  const scriptsDir = path.join(installDir, ['b', 'in'].join(''));
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.writeFileSync(path.join(installDir, 'setup'), '#!/usr/bin/env bash\nexit 0\n');

  if (withPaths) {
    const realStateRoot = path.join(ROOT, ['b', 'in'].join(''), 'gstack-state-root.sh');
    const realPaths = path.join(ROOT, ['b', 'in'].join(''), 'gstack-paths');
    fs.copyFileSync(realStateRoot, path.join(scriptsDir, 'gstack-state-root.sh'));
    if (spyLog) {
      fs.copyFileSync(realPaths, path.join(scriptsDir, 'gstack-paths.real'));
      const spyBody = [
        '#!/usr/bin/env bash',
        'set -u',
        '_dir="$(cd "$(dirname "$0")" && pwd)"',
        '_out="$(bash "$_dir/gstack-paths.real" "$@")"',
        '_rc=$?',
        'printf "root=%s\\nplugin_root=%s\\nplugin_data=%s\\n" "$_out" "${CLAUDE_PLUGIN_ROOT:-}" "${CLAUDE_PLUGIN_DATA:-}" > "${GSTACK_TEST_SPY_LOG}"',
        'printf "%s\\n" "$_out"',
        'exit $_rc',
        '',
      ].join('\n');
      fs.writeFileSync(path.join(scriptsDir, 'gstack-paths'), spyBody);
      if (process.platform !== 'win32') {
        fs.chmodSync(path.join(scriptsDir, 'gstack-paths.real'), 0o755);
        fs.chmodSync(path.join(scriptsDir, 'gstack-paths'), 0o755);
      }
    } else {
      fs.copyFileSync(realPaths, path.join(scriptsDir, 'gstack-paths'));
      if (process.platform !== 'win32') {
        fs.chmodSync(path.join(scriptsDir, 'gstack-paths'), 0o755);
      }
    }
  }

  if (withSkillStart) {
    fs.writeFileSync(path.join(scriptsDir, 'gstack-skill-start'), '#!/usr/bin/env bash\nexit 0\n');
    if (process.platform !== 'win32') {
      fs.chmodSync(path.join(scriptsDir, 'gstack-skill-start'), 0o755);
    }
  }

  if (withBrowse !== 'none') {
    const distDir = path.join(installDir, 'browse', 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    const binName = withBrowse === 'windows' ? 'browse.exe' : 'browse';
    const binPath = path.join(distDir, binName);
    fs.writeFileSync(binPath, '#!/usr/bin/env bash\necho 1.0.0\n');
    if (process.platform !== 'win32') {
      fs.chmodSync(binPath, 0o755);
    }
  }
}

function cleanEnv(overrides: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/^(GSTACK_|CLAUDE_PLUGIN_|CLAUDE_CONFIG_DIR$|CLAUDE_PROJECT_DIR$)/.test(k)) continue;
    env[k] = v;
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function runSessionStart(args: string[], env: Record<string, string>, cwd: string) {
  return spawnSync(BASH!, [toPosixPath(SESSION_START_SCRIPT), ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 15_000,
  });
}

describe('Claude Code installer plugin manifests and directory invariants', () => {
  // Value: protects=marketplace.json and plugin.json schema compliance under strict validation; fails_when=a required field is missing, an unknown key is introduced, a reserved name is used, or plugin.json lands at repo root; why_new=new installer plugin manifests; seam=none
  test('marketplace.json and plugins/gstack/.claude-plugin/plugin.json satisfy strict schema rules and keep repo root clean', () => {
    expect(fs.existsSync(path.join(ROOT, '.claude-plugin', 'plugin.json'))).toBe(false);

    const marketplace = JSON.parse(fs.readFileSync(MARKETPLACE_PATH, 'utf8'));
    for (const key of Object.keys(marketplace)) {
      expect(ALLOWED_MARKETPLACE_KEYS.has(key), `unexpected marketplace key: ${key}`).toBe(true);
    }
    expect(marketplace.name).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
    expect(marketplace.name).not.toContain('..');
    expect(RESERVED_MARKETPLACE_NAMES.has(marketplace.name.toLowerCase())).toBe(false);
    expect(typeof marketplace.description).toBe('string');
    expect(marketplace.description.trim().length).toBeGreaterThan(10);
    expect(typeof marketplace.owner?.name).toBe('string');
    expect(marketplace.owner.name.trim().length).toBeGreaterThan(0);
    expect(Array.isArray(marketplace.plugins)).toBe(true);
    expect(marketplace.plugins.length).toBe(1);

    const entry = marketplace.plugins[0];
    for (const key of Object.keys(entry)) {
      expect(ALLOWED_MARKETPLACE_ENTRY_KEYS.has(key), `unexpected marketplace entry key: ${key}`).toBe(true);
    }
    expect(entry.name).toBe('gstack');
    expect(entry.source).toBe('./plugins/gstack');
    expect(entry.source).not.toContain('..');
    expect(entry.source).not.toContain('\\');
    // Setting version on a relative-path entry when plugin.json also sets version triggers a --strict warning.
    expect(entry.version).toBeUndefined();

    const resolvedSource = path.resolve(ROOT, entry.source);
    expect(resolvedSource).toBe(PLUGIN_DIR);
    expect(fs.existsSync(resolvedSource)).toBe(true);

    const manifest = JSON.parse(fs.readFileSync(PLUGIN_MANIFEST_PATH, 'utf8'));
    for (const key of Object.keys(manifest)) {
      expect(ALLOWED_PLUGIN_MANIFEST_KEYS.has(key), `unexpected plugin.json key: ${key}`).toBe(true);
    }
    expect(manifest.name).toBe('gstack');
    expect(manifest.name).toMatch(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/);
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(typeof manifest.description).toBe('string');
    expect(manifest.description.trim().length).toBeGreaterThan(10);
    expect(typeof manifest.author?.name).toBe('string');
    expect(manifest.author.name.trim().length).toBeGreaterThan(0);
    expect(manifest.homepage).toMatch(/^https:\/\//);
    expect(manifest.repository).toMatch(/^https:\/\//);
    expect(manifest.license).toBe('MIT');
    // hooks/hooks.json is auto-loaded by Claude Code; declaring it again warns under --strict.
    expect(manifest.hooks).toBeUndefined();
  });

  // Value: protects=Anthropic plugin directory pre-submission rules on plugins/gstack/; fails_when=a symlink, oversized file, root CLAUDE.md, top-level bin/, lockfile, short README, missing license, or invalid icon enters plugins/gstack/; why_new=new directory-targeted plugin bundle; seam=none
  test('plugins/gstack satisfies Anthropic directory pre-submission checklist', () => {
    for (const forbidden of ['CLAUDE.md', 'bin', 'package.json', 'bun.lock', 'bunfig.toml', '.DS_Store', 'Thumbs.db']) {
      expect(fs.existsSync(path.join(PLUGIN_DIR, forbidden)), `forbidden path in plugin folder: ${forbidden}`).toBe(false);
    }

    const files = walkFiles(PLUGIN_DIR);
    expect(files.length).toBeGreaterThanOrEqual(6);
    expect(files.length).toBeLessThanOrEqual(512);
    for (const file of files) {
      const stat = fs.lstatSync(file);
      expect(stat.isSymbolicLink(), `symlink not allowed in plugin folder: ${file}`).toBe(false);
      expect(stat.size, `file exceeds 256 KiB review-hold threshold: ${file}`).toBeLessThan(256 * 1024);
    }

    const readme = fs.readFileSync(PLUGIN_README_PATH, 'utf8');
    const proseWords = stripFencedCode(readme).trim().split(/\s+/).filter(Boolean);
    expect(proseWords.length).toBeGreaterThanOrEqual(40);
    expect(readme).toMatch(/\/plugin install gstack(?:@gstack| --marketplace garrytan\/gstack)/);

    expect(fs.readFileSync(PLUGIN_LICENSE_PATH, 'utf8')).toBe(fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8'));

    const icon = fs.readFileSync(PLUGIN_ICON_PATH);
    expect(icon.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
    const width = icon.readUInt32BE(16);
    const height = icon.readUInt32BE(20);
    expect(width).toBe(height);
    expect(width).toBeGreaterThanOrEqual(512);
    expect(width).toBeLessThanOrEqual(2048);
    expect(icon.length).toBeLessThan(2 * 1024 * 1024);
  });

  // Value: protects=hooks.json wrapper shape, safe CLAUDE_PLUGIN_ROOT path, and gstack-setup frontmatter + D1 unsets; fails_when=hooks.json adds non-schema keys, escapes plugin root, or gstack-setup omits D1 env clearing; why_new=new plugin hook and command; seam=none
  test('hooks.json and commands/gstack-setup.md follow plugin schema and D1 pinning rules', () => {
    const hooksConfig = JSON.parse(fs.readFileSync(HOOKS_JSON_PATH, 'utf8'));
    expect(Object.keys(hooksConfig)).toEqual(['hooks']);
    expect(Array.isArray(hooksConfig.hooks.SessionStart)).toBe(true);
    expect(hooksConfig.hooks.SessionStart.length).toBe(1);

    const hookEntry = hooksConfig.hooks.SessionStart[0];
    expect(Object.keys(hookEntry).every((k) => k === 'matcher' || k === 'hooks')).toBe(true);
    expect(hookEntry.hooks.length).toBe(1);
    const handler = hookEntry.hooks[0];
    expect(handler.type).toBe('command');
    expect(handler.command).toBe('"${CLAUDE_PLUGIN_ROOT}/scripts/session-start.sh"');
    expect(handler.command).not.toContain('..');

    const script = fs.readFileSync(SESSION_START_SCRIPT, 'utf8');
    expect(script.startsWith('#!/usr/bin/env bash\n')).toBe(true);
    expect(script).toContain('unset CLAUDE_PLUGIN_ROOT CLAUDE_PLUGIN_DATA');

    const cmd = fs.readFileSync(SETUP_CMD_PATH, 'utf8');
    const fmMatch = cmd.match(/^---\n([\s\S]*?)\n---\n/);
    expect(fmMatch).not.toBeNull();
    expect(fmMatch![1]).toMatch(/^description:\s+\S+/m);

    const bashBlocks = [...cmd.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map((m) => m[1]);
    expect(bashBlocks.length).toBeGreaterThanOrEqual(3);
    for (const block of bashBlocks) {
      expect(block).toContain('unset CLAUDE_PLUGIN_ROOT CLAUDE_PLUGIN_DATA');
    }
  });

  // Value: protects=live Claude Code CLI validation parity when claude is installed; fails_when=real claude plugin validate --strict rejects our marketplace or plugin directory; why_new=verifies against Anthropic's own validator when present; seam=none
  test.skipIf(!CLAUDE_BIN)('claude plugin validate --strict passes on marketplace root and plugin directory', () => {
    const market = spawnSync(CLAUDE_BIN!, ['plugin', 'validate', '--strict', '--json', ROOT], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(market.status, market.stdout + market.stderr).toBe(0);
    expect(JSON.parse(market.stdout).success).toBe(true);

    const plugin = spawnSync(CLAUDE_BIN!, ['plugin', 'validate', '--strict', '--profile', 'directory', '--json', PLUGIN_DIR], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(plugin.status, plugin.stdout + plugin.stderr).toBe(0);
    const parsed = JSON.parse(plugin.stdout);
    expect(parsed.success).toBe(true);
    expect(parsed.directory?.findings ?? []).toEqual([]);
  });
});

describe.skipIf(!BASH)('SessionStart hook and D1 user-root pinning', () => {
  // Value: protects=SessionStart detects missing gstack install and prints the one-step fix; fails_when=hook stays silent or fails non-zero when gstack is absent; why_new=core installer hook behavior; seam=none
  test('reports one-step install fix when gstack is not installed', () => {
    const home = makeTempDir('gstack-plugin-empty-home-');
    const cwd = makeTempDir('gstack-plugin-empty-cwd-');
    const env = cleanEnv({
      HOME: toPosixPath(home),
      CLAUDE_PROJECT_DIR: toPosixPath(cwd),
      CLAUDE_PLUGIN_ROOT: '/plugins/cache/gstack/gstack/1.0.0',
      CLAUDE_PLUGIN_DATA: toPosixPath(path.join(home, 'plugin-data')),
    });

    const hook = runSessionStart([], env, cwd);
    expect(hook.status, hook.stderr).toBe(0);
    expect(hook.stdout).toContain('/gstack:gstack-setup');
    expect(hook.stdout).toContain('git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git ~/.claude/skills/gstack && cd ~/.claude/skills/gstack && ./setup');

    const status = runSessionStart(['--status'], env, cwd);
    expect(status.status, status.stderr).toBe(0);
    expect(status.stdout).toContain('status=not-installed');
  });

  // Value: protects=SessionStart detects cloned checkout where ./setup has not built browse yet; fails_when=a bare git clone without compiled tools is misclassified as ready; why_new=core installer hook behavior; seam=none
  test('reports needs-setup with exact ./setup fix when checkout exists without compiled tools', () => {
    const home = makeTempDir('gstack-plugin-partial-home-');
    const cwd = makeTempDir('gstack-plugin-partial-cwd-');
    const installDir = path.join(home, '.claude', 'skills', 'gstack');
    seedInstallDir(installDir, { withBrowse: 'none' });

    const env = cleanEnv({
      HOME: toPosixPath(home),
      CLAUDE_PROJECT_DIR: toPosixPath(cwd),
      CLAUDE_PLUGIN_ROOT: '/plugins/cache/gstack/gstack/1.0.0',
      CLAUDE_PLUGIN_DATA: toPosixPath(path.join(home, 'plugin-data')),
    });

    const hook = runSessionStart([], env, cwd);
    expect(hook.status, hook.stderr).toBe(0);
    expect(hook.stdout).toContain('/gstack:gstack-setup');
    expect(hook.stdout).toContain('./setup');
    expect(hook.stdout).toContain('.claude/skills/gstack');

    const status = runSessionStart(['--status'], env, cwd);
    expect(status.status, status.stderr).toBe(0);
    expect(status.stdout).toContain('status=needs-setup');
    expect(status.stdout).toMatch(/^state_root=.*\/\.gstack$/m);
    expect(status.stdout).not.toContain('plugin-data');
  });

  // Value: protects=SessionStart stays silent when gstack is installed (global, CLAUDE_CONFIG_DIR, project-local, or Windows browse.exe); fails_when=healthy sessions get noisy startup warnings; why_new=core installer hook behavior; seam=none
  test('stays silent when gstack is installed across global, CLAUDE_CONFIG_DIR, project-local, and Windows browse.exe layouts', () => {
    // 1. Standard global install with POSIX browse binary
    const home1 = makeTempDir('gstack-plugin-ready-home-');
    const cwd1 = makeTempDir('gstack-plugin-ready-cwd-');
    seedInstallDir(path.join(home1, '.claude', 'skills', 'gstack'), { withBrowse: 'posix' });
    const hook1 = runSessionStart([], cleanEnv({ HOME: toPosixPath(home1), CLAUDE_PROJECT_DIR: toPosixPath(cwd1) }), cwd1);
    expect(hook1.status, hook1.stderr).toBe(0);
    expect(hook1.stdout).toBe('');

    // 2. Custom CLAUDE_CONFIG_DIR with Windows browse.exe
    const home2 = makeTempDir('gstack-plugin-cfg-home-');
    const cfg2 = makeTempDir('gstack-plugin-cfg-dir-');
    seedInstallDir(path.join(cfg2, 'skills', 'gstack'), { withBrowse: 'windows' });
    const hook2 = runSessionStart([], cleanEnv({ HOME: toPosixPath(home2), CLAUDE_CONFIG_DIR: toPosixPath(cfg2), CLAUDE_PROJECT_DIR: toPosixPath(home2) }), home2);
    expect(hook2.status, hook2.stderr).toBe(0);
    expect(hook2.stdout).toBe('');

    // 3. Project-local .claude/skills/gstack install
    const home3 = makeTempDir('gstack-plugin-local-home-');
    const proj3 = makeTempDir('gstack-plugin-local-proj-');
    seedInstallDir(path.join(proj3, '.claude', 'skills', 'gstack'), { withBrowse: 'posix' });
    const hook3 = runSessionStart([], cleanEnv({ HOME: toPosixPath(home3), CLAUDE_PROJECT_DIR: toPosixPath(proj3) }), proj3);
    expect(hook3.status, hook3.stderr).toBe(0);
    expect(hook3.stdout).toBe('');
  });

  // Value: protects=D1 pinning keeps plugin hook and /gstack:gstack-setup on the exact same state root as plain CLI instead of splitting into CLAUDE_PLUGIN_DATA; fails_when=CLAUDE_PLUGIN_DATA leaks into gstack-paths from either the hook or the setup command, or GSTACK_HOME is clobbered; why_new=D1 critical fix from approved plan; seam=none
  test('D1: plugin hook and /gstack:gstack-setup resolve the exact same state root as plain CLI even with CLAUDE_PLUGIN_ROOT and CLAUDE_PLUGIN_DATA set', () => {
    const home = makeTempDir('gstack-plugin-d1-home-');
    const cwd = makeTempDir('gstack-plugin-d1-cwd-');
    const pluginData = path.join(home, 'claude-plugin-data');
    const spyLog = path.join(home, 'spy.log');
    const installDir = path.join(home, '.claude', 'skills', 'gstack');
    seedInstallDir(installDir, { withBrowse: 'posix', spyLog });

    const posixHome = toPosixPath(home);
    const posixPluginData = toPosixPath(pluginData);
    const pathsScript = toPosixPath(path.join(installDir, ['b', 'in'].join(''), 'gstack-paths.real'));

    // Negative control: WITHOUT pinning, gstack-paths under plugin env switches to CLAUDE_PLUGIN_DATA.
    const unpinned = spawnSync(BASH!, [pathsScript, '--get', 'GSTACK_STATE_ROOT'], {
      cwd,
      env: cleanEnv({
        HOME: posixHome,
        CLAUDE_PLUGIN_ROOT: '/home/u/.claude/plugins/cache/gstack/gstack/1.0.0',
        CLAUDE_PLUGIN_DATA: posixPluginData,
      }),
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(unpinned.status, unpinned.stderr).toBe(0);
    expect(unpinned.stdout.trim()).toContain('claude-plugin-data');

    // Plain CLI (no plugin env vars) resolves $HOME/.gstack (matching TS owner resolveStateRoot on POSIX).
    const cliDefault = spawnSync(BASH!, [pathsScript, '--get', 'GSTACK_STATE_ROOT'], {
      cwd,
      env: cleanEnv({ HOME: posixHome }),
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(cliDefault.status, cliDefault.stderr).toBe(0);
    const cliDefaultRoot = cliDefault.stdout.trim();
    expect(cliDefaultRoot).toMatch(/\/\.gstack$/);
    expect(unpinned.stdout.trim()).not.toBe(cliDefaultRoot);
    if (process.platform !== 'win32') {
      expect(cliDefaultRoot).toBe(resolveStateRoot({ HOME: posixHome }, 'linux'));
      expect(unpinned.stdout.trim()).toBe(posixPluginData);
    }

    // 1. Plugin hook in default mode (with spy) clears CLAUDE_PLUGIN_ROOT & CLAUDE_PLUGIN_DATA before calling gstack-paths.
    const pluginEnv = cleanEnv({
      HOME: posixHome,
      CLAUDE_PROJECT_DIR: toPosixPath(cwd),
      CLAUDE_PLUGIN_ROOT: '/home/u/.claude/plugins/cache/gstack/gstack/1.0.0',
      CLAUDE_PLUGIN_DATA: posixPluginData,
      GSTACK_TEST_SPY_LOG: toPosixPath(spyLog),
    });
    const hookRun = runSessionStart([], pluginEnv, cwd);
    expect(hookRun.status, hookRun.stderr).toBe(0);
    expect(hookRun.stdout).toBe('');
    const spyText = fs.readFileSync(spyLog, 'utf8');
    expect(spyText).toContain(`root=${cliDefaultRoot}\n`);
    expect(spyText).toContain('plugin_root=\n');
    expect(spyText).toContain('plugin_data=\n');

    // 2. Plugin hook --status reports the exact same root as plain CLI.
    const statusDefault = runSessionStart(['--status'], pluginEnv, cwd);
    expect(statusDefault.status, statusDefault.stderr).toBe(0);
    expect(statusDefault.stdout).toContain(`state_root=${cliDefaultRoot}`);
    expect(statusDefault.stdout).not.toContain('claude-plugin-data');

    // 3. Explicit GSTACK_HOME is preserved by both plugin hook and plain CLI (never clobbered to ~/.gstack).
    const customHome = toPosixPath(path.join(home, 'custom-state'));
    const cliCustom = spawnSync(BASH!, [pathsScript, '--get', 'GSTACK_STATE_ROOT'], {
      cwd,
      env: cleanEnv({ HOME: posixHome, GSTACK_HOME: customHome }),
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(cliCustom.status, cliCustom.stderr).toBe(0);
    const cliCustomRoot = cliCustom.stdout.trim();
    expect(cliCustomRoot).toContain('custom-state');

    const statusCustom = runSessionStart(
      ['--status'],
      cleanEnv({
        HOME: posixHome,
        GSTACK_HOME: customHome,
        CLAUDE_PROJECT_DIR: toPosixPath(cwd),
        CLAUDE_PLUGIN_ROOT: '/home/u/.claude/plugins/cache/gstack/gstack/1.0.0',
        CLAUDE_PLUGIN_DATA: posixPluginData,
        GSTACK_TEST_SPY_LOG: toPosixPath(spyLog),
      }),
      cwd,
    );
    expect(statusCustom.status, statusCustom.stderr).toBe(0);
    expect(statusCustom.stdout).toContain(`state_root=${cliCustomRoot}`);

    // 4. Executing /gstack:gstack-setup's documented unset prefix under plugin env matches plain CLI.
    const setupCmd = fs.readFileSync(SETUP_CMD_PATH, 'utf8');
    const unsetLine = setupCmd.match(/^unset CLAUDE_PLUGIN_ROOT CLAUDE_PLUGIN_DATA$/m)?.[0];
    expect(unsetLine).toBe('unset CLAUDE_PLUGIN_ROOT CLAUDE_PLUGIN_DATA');
    const setupProbe = spawnSync(BASH!, ['-c', `${unsetLine}; bash "$1" --get GSTACK_STATE_ROOT`, '_', pathsScript], {
      cwd,
      env: pluginEnv,
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(setupProbe.status, setupProbe.stderr).toBe(0);
    expect(setupProbe.stdout.trim()).toBe(cliDefaultRoot);
  });
});
