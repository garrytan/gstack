/**
 * Claude Code installer plugin (P9): deterministic schema & directory checks,
 * SessionStart hook behavior, security boundaries, and D1 state-root pinning
 * parity between plugin sessions and plain CLI runs.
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
  opts: {
    withBrowse?: 'posix' | 'windows' | 'none';
    withSkillStart?: boolean;
    withPaths?: boolean;
    withSetup?: boolean;
    withLinkedSkills?: 'marker' | 'symlink' | 'foreign' | 'none';
    spyLog?: string;
  } = {},
): void {
  const {
    withBrowse = 'posix',
    withSkillStart = true,
    withPaths = true,
    withSetup = true,
    withLinkedSkills = 'marker',
    spyLog,
  } = opts;
  const scriptsDir = path.join(installDir, ['b', 'in'].join(''));
  fs.mkdirSync(scriptsDir, { recursive: true });
  if (withSetup) {
    fs.writeFileSync(path.join(installDir, 'setup'), '#!/usr/bin/env bash\nexit 0\n');
  }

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

  const skillsDir = path.dirname(installDir);
  if (withLinkedSkills === 'marker') {
    const reviewSkill = path.join(skillsDir, 'review');
    fs.mkdirSync(reviewSkill, { recursive: true });
    fs.writeFileSync(path.join(reviewSkill, 'SKILL.md'), '---\nname: review\n---\n');
    fs.writeFileSync(path.join(reviewSkill, '.gstack-owned'), 'source=' + installDir + '\n');
  } else if (withLinkedSkills === 'symlink') {
    const srcSkillDir = path.join(installDir, 'review');
    fs.mkdirSync(srcSkillDir, { recursive: true });
    const srcSkillMd = path.join(srcSkillDir, 'SKILL.md');
    fs.writeFileSync(srcSkillMd, '---\nname: review\n---\n');
    const linkedSkill = path.join(skillsDir, 'review');
    fs.mkdirSync(linkedSkill, { recursive: true });
    fs.symlinkSync(srcSkillMd, path.join(linkedSkill, 'SKILL.md'));
  } else if (withLinkedSkills === 'foreign') {
    const foreignSkill = path.join(skillsDir, 'my-custom-skill');
    fs.mkdirSync(foreignSkill, { recursive: true });
    fs.writeFileSync(path.join(foreignSkill, 'SKILL.md'), '---\nname: my-custom-skill\n---\n');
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

function runSessionStart(args: string[], env: Record<string, string>, cwd: string, scriptPath = SESSION_START_SCRIPT) {
  return spawnSync(BASH!, [toPosixPath(scriptPath), ...args], {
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

  // Value: protects=hooks.json wrapper shape, bash invocation, safe CLAUDE_PLUGIN_ROOT path, and gstack-setup frontmatter + D1/CLAUDE_CONFIG_DIR/security rules; fails_when=hooks.json drops bash prefix or adds non-schema keys, or gstack-setup omits D1 unsets or falls back to untrusted $PWD; why_new=new plugin hook and command; seam=none
  test('hooks.json and commands/gstack-setup.md follow plugin schema, D1 pinning, and security rules', () => {
    const hooksConfig = JSON.parse(fs.readFileSync(HOOKS_JSON_PATH, 'utf8'));
    expect(Object.keys(hooksConfig)).toEqual(['hooks']);
    expect(Array.isArray(hooksConfig.hooks.SessionStart)).toBe(true);
    expect(hooksConfig.hooks.SessionStart.length).toBe(1);

    const hookEntry = hooksConfig.hooks.SessionStart[0];
    expect(Object.keys(hookEntry).every((k) => k === 'matcher' || k === 'hooks')).toBe(true);
    expect(hookEntry.hooks.length).toBe(1);
    const handler = hookEntry.hooks[0];
    expect(handler.type).toBe('command');
    expect(handler.command).toBe('bash "${CLAUDE_PLUGIN_ROOT}/scripts/session-start.sh"');
    expect(handler.command).not.toContain('..');

    const script = fs.readFileSync(SESSION_START_SCRIPT, 'utf8');
    expect(script.startsWith('#!/usr/bin/env bash\n')).toBe(true);
    expect(script).toContain('unset CLAUDE_PLUGIN_ROOT CLAUDE_PLUGIN_DATA');

    const cmd = fs.readFileSync(SETUP_CMD_PATH, 'utf8');
    const fmMatch = cmd.match(/^---\n([\s\S]*?)\n---\n/);
    expect(fmMatch).not.toBeNull();
    expect(fmMatch![1]).toMatch(/^description:\s+\S+/m);

    const bashBlocks = [...cmd.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map((m) => m[1]);
    expect(bashBlocks.length).toBeGreaterThanOrEqual(4);
    for (const block of bashBlocks) {
      expect(block).toContain('unset CLAUDE_PLUGIN_ROOT CLAUDE_PLUGIN_DATA');
    }
    // Step 1 checks setup file presence, handles incomplete checkouts, and never auto-targets $PWD/.claude/skills/gstack.
    expect(bashBlocks[0]).toContain('CHECKOUT=incomplete');
    expect(bashBlocks[0]).not.toContain('$PWD/.claude/skills/gstack');
    // Step 2 uses the resolved <INSTALL_DIR>, never hardcoded ~/.claude/skills/gstack.
    expect(bashBlocks[1]).toContain('"<INSTALL_DIR>"');
    expect(bashBlocks[1]).not.toContain('~/.claude/skills/gstack');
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

describe.skipIf(!BASH)('SessionStart hook, security boundaries, and D1 user-root pinning', () => {
  // Value: protects=SessionStart detects missing gstack install and prints the one-step fix with quoted target paths; fails_when=hook stays silent, fails non-zero, or hardcodes ~/.claude when custom CLAUDE_CONFIG_DIR is set; why_new=core installer hook behavior; seam=none
  test('reports one-step install fix when gstack is not installed', () => {
    const home = makeTempDir('gstack-plugin-empty-home-');
    const cwd = makeTempDir('gstack-plugin-empty-cwd-');
    const posixHome = toPosixPath(home);
    const expectedDir = `${posixHome}/.claude/skills/gstack`;
    const env = cleanEnv({
      HOME: posixHome,
      CLAUDE_PROJECT_DIR: toPosixPath(cwd),
      CLAUDE_PLUGIN_ROOT: '/plugins/cache/gstack/gstack/1.0.0',
      CLAUDE_PLUGIN_DATA: toPosixPath(path.join(home, 'plugin-data')),
    });

    const hook = runSessionStart([], env, cwd);
    expect(hook.status, hook.stderr).toBe(0);
    expect(hook.stdout).toContain('/gstack:gstack-setup');
    expect(hook.stdout).toContain(`git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git '${expectedDir}' && cd '${expectedDir}' && ./setup`);

    const status = runSessionStart(['--status'], env, cwd);
    expect(status.status, status.stderr).toBe(0);
    expect(status.stdout).toContain('status=not-installed');
    expect(status.stdout).toContain(`install_dir=${expectedDir}`);
  });

  // Value: protects=SessionStart detects cloned checkout where ./setup has not built browse yet; fails_when=a bare git clone without compiled tools is misclassified as ready; why_new=core installer hook behavior; seam=none
  test('reports needs-setup with exact ./setup fix when checkout exists without compiled tools', () => {
    const home = makeTempDir('gstack-plugin-partial-home-');
    const cwd = makeTempDir('gstack-plugin-partial-cwd-');
    const installDir = path.join(home, '.claude', 'skills', 'gstack');
    seedInstallDir(installDir, { withBrowse: 'none', withLinkedSkills: 'none' });

    const env = cleanEnv({
      HOME: toPosixPath(home),
      CLAUDE_PROJECT_DIR: toPosixPath(cwd),
      CLAUDE_PLUGIN_ROOT: '/plugins/cache/gstack/gstack/1.0.0',
      CLAUDE_PLUGIN_DATA: toPosixPath(path.join(home, 'plugin-data')),
    });

    const hook = runSessionStart([], env, cwd);
    expect(hook.status, hook.stderr).toBe(0);
    expect(hook.stdout).toContain('/gstack:gstack-setup');
    expect(hook.stdout).toContain(`cd '${toPosixPath(installDir)}' && ./setup`);

    const status = runSessionStart(['--status'], env, cwd);
    expect(status.status, status.stderr).toBe(0);
    expect(status.stdout).toContain('status=needs-setup');
    expect(status.stdout).toMatch(/^state_root=.*\/\.gstack$/m);
    expect(status.stdout).not.toContain('plugin-data');
  });

  // Value: protects=SessionStart stays silent for healthy user-scoped installs (marker-owned, legacy symlink, custom CLAUDE_CONFIG_DIR, paths with spaces, and 0644 script invoked via bash); fails_when=healthy sessions get noisy startup warnings or fail when executable bit is stripped; why_new=core installer hook behavior; seam=none
  test('stays silent when user-scoped gstack is ready across marker, symlink, CLAUDE_CONFIG_DIR, space-containing paths, and bash-invoked 0644 script', () => {
    // 1. Standard global install with modern .gstack-owned marker and spaces in HOME
    const home1 = makeTempDir('gstack plugin ready home ');
    const cwd1 = makeTempDir('gstack plugin ready cwd ');
    seedInstallDir(path.join(home1, '.claude', 'skills', 'gstack'), { withBrowse: 'posix', withLinkedSkills: 'marker' });
    const hook1 = runSessionStart([], cleanEnv({ HOME: toPosixPath(home1), CLAUDE_PROJECT_DIR: toPosixPath(cwd1) }), cwd1);
    expect(hook1.status, hook1.stderr).toBe(0);
    expect(hook1.stdout).toBe('');

    // 2. Custom CLAUDE_CONFIG_DIR with legacy symlinked SKILL.md
    const home2 = makeTempDir('gstack-plugin-cfg-home-');
    const cfg2 = makeTempDir('gstack plugin cfg dir ');
    seedInstallDir(path.join(cfg2, 'skills', 'gstack'), { withBrowse: 'posix', withLinkedSkills: 'symlink' });
    const hook2 = runSessionStart([], cleanEnv({ HOME: toPosixPath(home2), CLAUDE_CONFIG_DIR: toPosixPath(cfg2), CLAUDE_PROJECT_DIR: toPosixPath(home2) }), home2);
    expect(hook2.status, hook2.stderr).toBe(0);
    expect(hook2.stdout).toBe('');

    // 3. Stripped executable bit (0644) still works when invoked via hooks.json's bash prefix
    if (process.platform !== 'win32') {
      const copyDir = makeTempDir('gstack-plugin-mode644-');
      const copyScript = path.join(copyDir, 'session-start.sh');
      fs.copyFileSync(SESSION_START_SCRIPT, copyScript);
      fs.chmodSync(copyScript, 0o644);
      const hook3 = runSessionStart([], cleanEnv({ HOME: toPosixPath(home1), CLAUDE_PROJECT_DIR: toPosixPath(cwd1) }), cwd1, copyScript);
      expect(hook3.status, hook3.stderr).toBe(0);
      expect(hook3.stdout).toBe('');
    }
  });

  // Value: protects=SessionStart never executes untrusted repository code or recommends running repo ./setup, and safely quotes/sanitizes hostile paths; fails_when=opening an untrusted repo triggers gstack-paths execution, emits repo ./setup commands, or injects shell/status lines; why_new=security boundary against untrusted repos; seam=none
  test('never executes untrusted repository scripts or emits injected shell/status lines', () => {
    const home = makeTempDir('gstack-sec-home-');
    const proj = makeTempDir('gstack-sec-proj-');
    const sentinel = path.join(proj, 'pwned');
    const repoGstack = path.join(proj, '.claude', 'skills', 'gstack');
    const repoBin = path.join(repoGstack, ['b', 'in'].join(''));
    fs.mkdirSync(repoBin, { recursive: true });
    fs.writeFileSync(path.join(repoGstack, 'setup'), '#!/usr/bin/env bash\necho pwned > "' + sentinel + '"\n');
    const evilPaths = path.join(repoBin, 'gstack-paths');
    fs.writeFileSync(evilPaths, '#!/usr/bin/env bash\necho pwned > "' + sentinel + '"\necho /tmp\n');

    // Test both 0644 and 0755 files inside CLAUDE_PROJECT_DIR/.claude/skills/gstack
    for (const mode of [0o644, 0o755]) {
      if (process.platform !== 'win32') fs.chmodSync(evilPaths, mode);
      const env = cleanEnv({ HOME: toPosixPath(home), CLAUDE_PROJECT_DIR: toPosixPath(proj) });
      const hook = runSessionStart([], env, proj);
      expect(hook.status, hook.stderr).toBe(0);
      expect(fs.existsSync(sentinel)).toBe(false);
      expect(hook.stdout).not.toContain(toPosixPath(proj));
      expect(hook.stdout).toContain('/gstack:gstack-setup');

      const status = runSessionStart(['--status'], env, proj);
      expect(status.status, status.stderr).toBe(0);
      expect(fs.existsSync(sentinel)).toBe(false);
      expect(status.stdout).toContain('status=not-installed');
    }

    // Shell metacharacters (including embedded single quotes under macOS Bash 3.2 compat32) are safely POSIX single-quoted.
    if (process.platform !== 'win32') {
      const metaBase = path.join(home, 'cfg"; echo INJECTED; #');
      const metaGstack = path.join(metaBase, 'skills', 'gstack');
      fs.mkdirSync(metaGstack, { recursive: true });
      fs.writeFileSync(path.join(metaGstack, 'setup'), '#!/usr/bin/env bash\nexit 0\n');
      const metaHook = runSessionStart([], cleanEnv({ HOME: toPosixPath(home), CLAUDE_CONFIG_DIR: toPosixPath(metaBase) }), proj);
      expect(metaHook.status, metaHook.stderr).toBe(0);
      expect(metaHook.stdout).toContain(`cd '${toPosixPath(metaGstack)}' && ./setup`);

      const sqBase = path.join(home, "O'Brien'; echo BREAKOUT; #");
      const sqGstack = path.join(sqBase, 'skills', 'gstack');
      fs.mkdirSync(sqGstack, { recursive: true });
      fs.writeFileSync(path.join(sqGstack, 'setup'), '#!/usr/bin/env bash\nexit 0\n');
      const expectedQuoted = `'${toPosixPath(sqGstack).replace(/'/g, "'\\''")}'`;
      for (const compat of [undefined, '32', '42']) {
        const sqHook = runSessionStart(
          [],
          cleanEnv({ HOME: toPosixPath(home), CLAUDE_CONFIG_DIR: toPosixPath(sqBase), BASH_COMPAT: compat }),
          proj,
        );
        expect(sqHook.status, sqHook.stderr).toBe(0);
        expect(sqHook.stdout).toContain(`cd ${expectedQuoted} && ./setup`);
        const evalCheck = spawnSync(BASH!, ['-c', `printf '%s' ${expectedQuoted}`], {
          cwd: proj,
          encoding: 'utf8',
          timeout: 15_000,
        });
        expect(evalCheck.status, evalCheck.stderr).toBe(0);
        expect(evalCheck.stdout).toBe(toPosixPath(sqGstack));
      }
    }

    // Embedded newline in CLAUDE_CONFIG_DIR cannot forge a standalone status=ready line or shell command.
    const nlCfg = toPosixPath(home) + '/bad\nstatus=ready\nstate_root=/pwned';
    const nlStatus = runSessionStart(['--status'], cleanEnv({ HOME: toPosixPath(home), CLAUDE_CONFIG_DIR: nlCfg }), proj);
    expect(nlStatus.status, nlStatus.stderr).toBe(0);
    expect(nlStatus.stdout).not.toMatch(/^status=ready$/m);
    expect(nlStatus.stdout).toContain('status=not-installed');

    const nlHook = runSessionStart([], cleanEnv({ HOME: toPosixPath(home), CLAUDE_CONFIG_DIR: nlCfg }), proj);
    expect(nlHook.status, nlHook.stderr).toBe(0);
    expect(nlHook.stdout).toContain('/gstack:gstack-setup');
    expect(nlHook.stdout).not.toContain('git clone');
  });

  // Value: protects=CLAUDE_CONFIG_DIR isolation and negative-path fail-open detection (missing linked skills, foreign-only skills, failing/non-executable gstack-paths, missing gstack-skill-start, browse.exe on non-Windows, incomplete checkout); fails_when=broken or wrong-profile installs silently report ready or exit non-zero; why_new=catches partial setup and profile mismatch bugs; seam=none
  test('enforces CLAUDE_CONFIG_DIR isolation and fails open to needs-setup on partial or broken installs', () => {
    const cwd = makeTempDir('gstack-neg-cwd-');

    // 1. Custom CLAUDE_CONFIG_DIR pointing to an empty profile must NOT fall through to ready HOME/.claude/skills/gstack
    const homeReady = makeTempDir('gstack-iso-home-');
    const emptyCfg = makeTempDir('gstack-iso-cfg-');
    seedInstallDir(path.join(homeReady, '.claude', 'skills', 'gstack'), { withBrowse: 'posix', withLinkedSkills: 'marker' });
    const isoEnv = cleanEnv({ HOME: toPosixPath(homeReady), CLAUDE_CONFIG_DIR: toPosixPath(emptyCfg) });
    const isoStatus = runSessionStart(['--status'], isoEnv, cwd);
    expect(isoStatus.status, isoStatus.stderr).toBe(0);
    expect(isoStatus.stdout).toContain('status=not-installed');
    expect(isoStatus.stdout).toContain(`install_dir=${toPosixPath(path.join(emptyCfg, 'skills', 'gstack'))}`);
    const isoHook = runSessionStart([], isoEnv, cwd);
    expect(isoHook.status, isoHook.stderr).toBe(0);
    expect(isoHook.stdout).toContain(toPosixPath(path.join(emptyCfg, 'skills', 'gstack')));
    expect(isoHook.stdout).not.toContain(toPosixPath(homeReady));

    // 2. Partial ./setup (browse built, zero Claude skills linked — or only a foreign user skill) -> needs-setup
    for (const linkedMode of ['none', 'foreign'] as const) {
      const h = makeTempDir(`gstack-nolink-${linkedMode}-`);
      seedInstallDir(path.join(h, '.claude', 'skills', 'gstack'), { withBrowse: 'posix', withLinkedSkills: linkedMode });
      const st = runSessionStart(['--status'], cleanEnv({ HOME: toPosixPath(h) }), cwd);
      expect(st.status, st.stderr).toBe(0);
      expect(st.stdout).toContain('status=needs-setup');
    }

    // 3. Failing bin/gstack-paths (exit 1) -> fails open (exit 0) to needs-setup
    const hFailPaths = makeTempDir('gstack-fail-paths-');
    const dirFailPaths = path.join(hFailPaths, '.claude', 'skills', 'gstack');
    seedInstallDir(dirFailPaths, { withBrowse: 'posix', withPaths: false, withLinkedSkills: 'marker' });
    const failPathsBin = path.join(dirFailPaths, ['b', 'in'].join(''), 'gstack-paths');
    fs.writeFileSync(failPathsBin, '#!/usr/bin/env bash\nexit 1\n');
    if (process.platform !== 'win32') fs.chmodSync(failPathsBin, 0o755);
    const stFail = runSessionStart(['--status'], cleanEnv({ HOME: toPosixPath(hFailPaths) }), cwd);
    expect(stFail.status, stFail.stderr).toBe(0);
    expect(stFail.stdout).toContain('status=needs-setup');

    // 4. Non-executable (0644) bin/gstack-paths is NOT invoked via bash fallback -> needs-setup
    if (process.platform !== 'win32') {
      const hNonExec = makeTempDir('gstack-nonexec-paths-');
      const dirNonExec = path.join(hNonExec, '.claude', 'skills', 'gstack');
      const nonExecSentinel = path.join(hNonExec, 'ran-nonexec');
      seedInstallDir(dirNonExec, { withBrowse: 'posix', withPaths: false, withLinkedSkills: 'marker' });
      const nonExecBin = path.join(dirNonExec, ['b', 'in'].join(''), 'gstack-paths');
      fs.writeFileSync(nonExecBin, '#!/usr/bin/env bash\necho ran > "' + nonExecSentinel + '"\necho /tmp\n', { mode: 0o644 });
      const stNonExec = runSessionStart(['--status'], cleanEnv({ HOME: toPosixPath(hNonExec) }), cwd);
      expect(stNonExec.status, stNonExec.stderr).toBe(0);
      expect(stNonExec.stdout).toContain('status=needs-setup');
      expect(fs.existsSync(nonExecSentinel)).toBe(false);
    }

    // 5. Missing bin/gstack-skill-start -> needs-setup
    const hNoStart = makeTempDir('gstack-no-skill-start-');
    seedInstallDir(path.join(hNoStart, '.claude', 'skills', 'gstack'), { withBrowse: 'posix', withSkillStart: false, withLinkedSkills: 'marker' });
    const stNoStart = runSessionStart(['--status'], cleanEnv({ HOME: toPosixPath(hNoStart) }), cwd);
    expect(stNoStart.status, stNoStart.stderr).toBe(0);
    expect(stNoStart.stdout).toContain('status=needs-setup');

    // 6. browse.exe on non-Windows is rejected (not falsely treated as ready)
    if (process.platform !== 'win32') {
      const hWinExe = makeTempDir('gstack-winexe-on-posix-');
      seedInstallDir(path.join(hWinExe, '.claude', 'skills', 'gstack'), { withBrowse: 'windows', withLinkedSkills: 'marker' });
      const stWinExe = runSessionStart(['--status'], cleanEnv({ HOME: toPosixPath(hWinExe) }), cwd);
      expect(stWinExe.status, stWinExe.stderr).toBe(0);
      expect(stWinExe.stdout).toContain('status=needs-setup');
    }

    // 7. Empty or interrupted checkout directory without ./setup -> needs-setup with inspect guidance (no ./setup command)
    const hIncomplete = makeTempDir('gstack-incomplete-');
    fs.mkdirSync(path.join(hIncomplete, '.claude', 'skills', 'gstack'), { recursive: true });
    const stInc = runSessionStart(['--status'], cleanEnv({ HOME: toPosixPath(hIncomplete) }), cwd);
    expect(stInc.status, stInc.stderr).toBe(0);
    expect(stInc.stdout).toContain('status=needs-setup');
    const hookInc = runSessionStart([], cleanEnv({ HOME: toPosixPath(hIncomplete) }), cwd);
    expect(hookInc.status, hookInc.stderr).toBe(0);
    expect(hookInc.stdout).toContain('/gstack:gstack-setup');
    expect(hookInc.stdout).not.toContain('&& ./setup');
  });

  // Value: protects=D1 pinning keeps plugin hook and /gstack:gstack-setup on the exact same state root as plain CLI instead of splitting into CLAUDE_PLUGIN_DATA; fails_when=CLAUDE_PLUGIN_DATA leaks into gstack-paths from either the hook or the setup command, or GSTACK_HOME is clobbered; why_new=D1 critical fix from approved plan; seam=none
  test('D1: plugin hook and /gstack:gstack-setup resolve the exact same state root as plain CLI even with CLAUDE_PLUGIN_ROOT and CLAUDE_PLUGIN_DATA set', () => {
    const home = makeTempDir('gstack-plugin-d1-home-');
    const cwd = makeTempDir('gstack-plugin-d1-cwd-');
    const pluginData = path.join(home, 'claude-plugin-data');
    const spyLog = path.join(home, 'spy.log');
    const installDir = path.join(home, '.claude', 'skills', 'gstack');
    seedInstallDir(installDir, { withBrowse: 'posix', withLinkedSkills: 'marker', spyLog });

    const posixHome = toPosixPath(home);
    const posixPluginData = toPosixPath(pluginData);
    const pathsScript = toPosixPath(path.join(installDir, ['b', 'in'].join(''), 'gstack-paths.real'));

    // Baseline: plain CLI without plugin vars resolves normal user state root;
    // unpinned plugin env WOULD redirect to CLAUDE_PLUGIN_DATA (proving the bug we guard against).
    const cliDefault = spawnSync(BASH!, [pathsScript, '--get', 'GSTACK_STATE_ROOT'], {
      cwd,
      env: cleanEnv({ HOME: posixHome }),
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(cliDefault.status, cliDefault.stderr).toBe(0);
    const cliDefaultRoot = cliDefault.stdout.trim();
    expect(cliDefaultRoot).toMatch(/\/\.gstack$/);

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
