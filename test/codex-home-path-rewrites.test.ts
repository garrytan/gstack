/**
 * Regression tests for #5260: $HOME and ${HOME} path rewrites on Codex and
 * other external hosts, rewriteInstallRoot under --install-root, and
 * ./setup --status resolution of section-file SKILL.md pointers.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ALL_HOST_CONFIGS } from '../hosts';
import { runGeneration } from '../scripts/gen-skill-docs';
import { cleanupFixtures, cleanupSeed, fixtureWriteFileSync, makeFixture, makeSource, runSetup } from './helpers/install-fixture';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-5260-'));
const allRenderDir = path.join(tmp, 'all');
const installRootClaudeDir = path.join(tmp, 'install-claude');
const installRootCodexDir = path.join(tmp, 'install-codex');
const installRootOpencodeDir = path.join(tmp, 'install-opencode');
const CUSTOM_ROOT = '/opt/custom-gstack';

function walkMd(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? walkMd(path.join(dir, e.name)) : e.name.endsWith('.md') ? [path.join(dir, e.name)] : []);
}

beforeAll(async () => {
  for (const [host, outputRoot, installRoot] of [
    ['all', allRenderDir, undefined],
    ['claude', installRootClaudeDir, CUSTOM_ROOT],
    ['codex', installRootCodexDir, CUSTOM_ROOT],
    ['opencode', installRootOpencodeDir, CUSTOM_ROOT],
  ] as const) {
    const res = await runGeneration({ host, outputRoot, installRoot, log: () => {} });
    if (res.exitCode !== 0) {
      throw new Error(res.diagnostics.filter(d => d.kind === 'error').map(d => d.message).join('\n'));
    }
  }
});

afterAll(() => {
  cleanupFixtures();
  cleanupSeed();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('#5260: Codex and external host $HOME/${HOME} path rewrites', () => {
  test('zero rendered Codex skills or sections reference nonexistent $HOME/${HOME}/~/.agents/skills/gstack or .claude/skills/gstack', () => {
    const codexBase = path.join(allRenderDir, '.agents', 'skills');
    const files = walkMd(codexBase);
    expect(files.length).toBeGreaterThan(50);

    const deadAgentsRefs: string[] = [];
    const leftoverClaudeRefs: string[] = [];
    for (const file of files) {
      const rel = path.relative(codexBase, file);
      const text = fs.readFileSync(file, 'utf8');
      for (const m of text.matchAll(/(?:\$HOME|\$\{HOME\}|~)\/\.agents\/skills\/gstack[^\s"`'\)]*/g)) {
        deadAgentsRefs.push(`${rel}: ${m[0]}`);
      }
      for (const m of text.matchAll(/(?:\$HOME|\$\{HOME\}|~)\/\.claude\/skills\/gstack[^\s"`'\)]*/g)) {
        leftoverClaudeRefs.push(`${rel}: ${m[0]}`);
      }
    }
    expect(deadAgentsRefs).toEqual([]);
    expect(leftoverClaudeRefs).toEqual([]);

    const shipDoc = fs.readFileSync(path.join(codexBase, 'gstack-ship', 'sections', 'documentation.md'), 'utf8');
    expect(shipDoc).toContain('Read `$GSTACK_ROOT/document-release/SKILL.md` and its sections.');
    expect(shipDoc).not.toContain('.agents/skills/gstack/document-release');
  });

  test('hosts whose localSkillRoot differs from globalRoot never emit $HOME/${HOME}/~/<localSkillRoot>', () => {
    const splitHosts = ALL_HOST_CONFIGS.filter(h => h.name !== 'claude' && h.localSkillRoot !== h.globalRoot);
    expect(splitHosts.map(h => h.name).sort()).toEqual(['agy', 'codex', 'copilot', 'opencode']);

    const bad: string[] = [];
    for (const host of splitHosts) {
      const base = path.join(allRenderDir, host.hostSubdir, 'skills');
      const escapedLocal = host.localSkillRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?:\\$HOME|\\$\\{HOME\\}|~)/${escapedLocal}[^\\s"\`'\\)]*`, 'g');
      for (const file of walkMd(base)) {
        const rel = path.relative(base, file);
        const text = fs.readFileSync(file, 'utf8');
        for (const m of text.matchAll(re)) {
          bad.push(`${host.name}: ${rel}: ${m[0]}`);
        }
      }
    }
    expect(bad).toEqual([]);

    expect(fs.readFileSync(path.join(allRenderDir, '.factory', 'skills', 'gstack-ship', 'sections', 'documentation.md'), 'utf8'))
      .toContain('Read `$GSTACK_ROOT/document-release/SKILL.md` and its sections.');
    expect(fs.readFileSync(path.join(allRenderDir, '.opencode', 'skills', 'gstack-ship', 'sections', 'documentation.md'), 'utf8'))
      .toContain('Read `${HOME}/.config/opencode/skills/gstack/document-release/SKILL.md` and its sections.');
    expect(fs.readFileSync(path.join(allRenderDir, '.copilot', 'skills', 'gstack-ship', 'sections', 'documentation.md'), 'utf8'))
      .toContain('Read `${HOME}/.copilot/skills/gstack/document-release/SKILL.md` and its sections.');
    expect(fs.readFileSync(path.join(allRenderDir, '.agy', 'skills', 'gstack-ship', 'sections', 'documentation.md'), 'utf8'))
      .toContain('Read `${HOME}/.gemini/antigravity-cli/skills/gstack/document-release/SKILL.md` and its sections.');
  });

  test('rewriteInstallRoot rewrites ${HOME} and $HOME forms under --install-root', () => {
    const claudeDoc = fs.readFileSync(path.join(installRootClaudeDir, 'ship', 'sections', 'documentation.md'), 'utf8');
    expect(claudeDoc).toContain(`Read \`${CUSTOM_ROOT}/document-release/SKILL.md\` and its sections.`);
    expect(claudeDoc).not.toContain('${HOME}/.claude/skills/gstack');

    const opencodeDoc = fs.readFileSync(path.join(installRootOpencodeDir, '.opencode', 'skills', 'gstack-ship', 'sections', 'documentation.md'), 'utf8');
    expect(opencodeDoc).toContain(`Read \`${CUSTOM_ROOT}/document-release/SKILL.md\` and its sections.`);
    expect(opencodeDoc).not.toContain('${HOME}/.config/opencode/skills/gstack');

    const codexDoc = fs.readFileSync(path.join(installRootCodexDir, '.agents', 'skills', 'gstack-ship', 'sections', 'documentation.md'), 'utf8');
    expect(codexDoc).toContain('Read `$GSTACK_ROOT/document-release/SKILL.md` and its sections.');
    expect(codexDoc).not.toContain('.agents/skills/gstack/document-release');
  });

  test('external host gstack-upgrade resolves source checkouts via .source-path, never a runtime root', () => {
    for (const [hostSubdir, expectedSourcePath] of [
      ['.agents', '$GSTACK_ROOT/.source-path'],
      ['.factory', '$GSTACK_ROOT/.source-path'],
      ['.opencode', '$HOME/.config/opencode/skills/gstack/.source-path'],
    ] as const) {
      const md = fs.readFileSync(path.join(allRenderDir, hostSubdir, 'skills', 'gstack-upgrade', 'SKILL.md'), 'utf8');
      expect(md, hostSubdir).toContain(`cat "${expectedSourcePath}" 2>/dev/null`);
      expect(md, hostSubdir).toContain('INSTALL_DIR="$_SRC"');
      expect(md, hostSubdir).not.toContain('elif [ -d "$GSTACK_ROOT" ]');
      expect(md, hostSubdir).not.toContain('INSTALL_DIR="$HOME/.config/opencode/skills/gstack"');
    }
  });
});

describe.skipIf(process.platform === 'win32')('#5260: ./setup --status verifies section-file SKILL.md and ${HOME} pointers', () => {
  test('Codex install resolves $GSTACK_ROOT/document-release/SKILL.md and flags a broken ${HOME}/.agents path', () => {
    const f = makeFixture();
    const src = makeSource(f, path.join(f.dir, 'gstack'));
    const install = runSetup(f, path.join(src, 'setup'), ['--host', 'codex']);
    expect(install.status, install.stdout + install.stderr).toBe(0);

    const okStatus = runSetup(f, path.join(src, 'setup'), ['--status']);
    expect(okStatus.status, okStatus.stdout + okStatus.stderr).toBe(0);
    expect(okStatus.stdout).toMatch(/codex global: router is a real file; section links: \d+ checked, all resolve/);

    const docSection = path.join(f.home, '.codex', 'skills', 'gstack-ship', 'sections', 'documentation.md');
    const orig = fs.readFileSync(docSection, 'utf8');
    expect(orig).toContain('Read `$GSTACK_ROOT/document-release/SKILL.md`');
    fixtureWriteFileSync(docSection, orig.replace('$GSTACK_ROOT/document-release/SKILL.md', '${HOME}/.agents/skills/gstack/document-release/SKILL.md'));

    const badStatus = runSetup(f, path.join(src, 'setup'), ['--status']);
    expect(badStatus.status).toBe(1);
    expect(badStatus.stdout).toContain('gstack-ship/sections/documentation.md names ${HOME}/.agents/skills/gstack/document-release/SKILL.md');
  }, 60_000);
});
