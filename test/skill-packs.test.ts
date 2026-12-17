import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DEFAULT_PACK,
  FULL_PACK,
  OPT_IN_MANIFEST_FILE,
  SKILL_PACKS_FILE,
  buildOptInManifest,
  isSkillEnabled,
  listAllPackSkills,
  loadSkillPacks,
  normalizeSkillName,
  renderOptInManifestJson,
  resolveSkillPacks,
  validateSkillPacksRegistry,
} from '../lib/skill-packs';
import {
  FULL_PREAMBLE_REFERENCE_PATH,
  HOT_PATH_GEMINI_OVERLAY_MAX_BYTES,
  HOT_PATH_PREAMBLE_MAX_BYTES,
  generateHotPathPreambleStub,
  shouldAppendHotPathOverlay,
} from '../scripts/resolvers/preamble/generate-hot-path-stub';
import { ALL_HOST_CONFIGS } from '../hosts';
import { PRELUDE_BYTE_BUDGET } from '../scripts/resolvers/runtime-root';
import { newestModel } from '../lib/model-families';
import { resolveModel } from '../scripts/models';
import { generateSharedPreambleFile } from '../scripts/resolvers/preamble-hoist';
import { HOST_PATHS, type TemplateContext } from '../scripts/resolvers/types';

const ROOT = path.resolve(import.meta.dir, '..');

const EXPECTED_CORE_10 = [
  'office-hours',
  'autoplan',
  'plan-ceo-review',
  'plan-eng-review',
  'review',
  'qa',
  'ship',
  'careful',
  'freeze',
  'unfreeze',
];

describe('skill packs registry (packs/skill-packs.json)', () => {
  test('validates cleanly with zero duplicates, zero orphans, and explicit opt-in routing', () => {
    expect(validateSkillPacksRegistry(ROOT)).toEqual([]);
  });

  test('default core pack contains the exact Core-10 skills', () => {
    const registry = loadSkillPacks(ROOT);
    expect(registry.schema_version).toBe(1);
    expect(registry.default_pack).toBe(DEFAULT_PACK);
    expect(registry.routing).toBe('explicit-opt-in');
    expect(registry.packs.core?.skills).toEqual(EXPECTED_CORE_10);
  });

  test('all existing repo skill source directories remain intact and are covered by full', () => {
    const registry = loadSkillPacks(ROOT);
    const allSkills = listAllPackSkills(registry);
    expect(allSkills.size).toBeGreaterThanOrEqual(60);
    for (const skill of allSkills) {
      expect(fs.existsSync(path.join(ROOT, skill, 'SKILL.md.tmpl'))).toBe(true);
    }
    const full = resolveSkillPacks({ packs: FULL_PACK, registry });
    expect(full.isFull).toBe(true);
    expect(full.coreOnly).toBe(false);
    expect(full.enabledSkills.size).toBe(allSkills.size);
  });

  test('resolveSkillPacks defaults to Core-10 and expands opt-in packs on top of core', () => {
    const registry = loadSkillPacks(ROOT);
    const def = resolveSkillPacks({ registry });
    expect(def.coreOnly).toBe(true);
    expect(def.isFull).toBe(false);
    expect([...def.enabledSkills].sort()).toEqual([...EXPECTED_CORE_10].sort());

    const withDesign = resolveSkillPacks({ packs: 'design', registry });
    expect(withDesign.coreOnly).toBe(false);
    expect(withDesign.isFull).toBe(false);
    expect(withDesign.enabledSkills.has('review')).toBe(true);
    expect(withDesign.enabledSkills.has('design-review')).toBe(true);
    expect(withDesign.enabledSkills.has('ios-qa')).toBe(false);

    const multi = resolveSkillPacks({ packs: 'design,ios', registry });
    expect(multi.enabledSkills.has('design-html')).toBe(true);
    expect(multi.enabledSkills.has('ios-qa')).toBe(true);
    expect(multi.enabledSkills.has('browse')).toBe(false);
  });

  test('resolveSkillPacks handles --include normalization, disabled subtraction, and invalid names', () => {
    const registry = loadSkillPacks(ROOT);
    expect(normalizeSkillName('/gstack-ship')).toBe('ship');
    expect(normalizeSkillName('gstack-codex')).toBe('codex');
    expect(normalizeSkillName('gstack-upgrade')).toBe('gstack-upgrade');

    const withInclude = resolveSkillPacks({
      includes: ['/gstack-codex', 'gstack-upgrade', 'retro'],
      registry,
    });
    expect(withInclude.coreOnly).toBe(false);
    expect(withInclude.enabledSkills.has('codex')).toBe(true);
    expect(withInclude.enabledSkills.has('gstack-upgrade')).toBe(true);
    expect(withInclude.enabledSkills.has('retro')).toBe(true);
    expect(withInclude.enabledSkills.size).toBe(13);

    const withDisabled = resolveSkillPacks({
      packs: 'core',
      disabled: ['qa', 'gstack-ship'],
      registry,
    });
    expect(withDisabled.enabledSkills.has('qa')).toBe(false);
    expect(withDisabled.enabledSkills.has('ship')).toBe(false);
    expect(withDisabled.enabledSkills.size).toBe(8);

    expect(isSkillEnabled('gstack', withDisabled.enabledSkills)).toBe(true);
    expect(isSkillEnabled('_gstack-command', withDisabled.enabledSkills)).toBe(true);
    expect(isSkillEnabled('gstack-upgrade', withDisabled.enabledSkills)).toBe(true);
    expect(isSkillEnabled('review', withDisabled.enabledSkills)).toBe(true);
    expect(isSkillEnabled('design-review', withDisabled.enabledSkills)).toBe(false);

    expect(() => resolveSkillPacks({ packs: 'nonexistent-pack', registry })).toThrow(/Unknown skill pack/);
    expect(() => resolveSkillPacks({ includes: 'nonexistent-skill', registry })).toThrow(/Unknown skill/);
  });
});

describe('opt-in manifest for gskills (packs/opt-in-manifest.json)', () => {
  test('committed manifest matches generated JSON byte-for-byte', () => {
    const committed = fs.readFileSync(path.join(ROOT, OPT_IN_MANIFEST_FILE), 'utf-8');
    expect(committed).toBe(renderOptInManifestJson(ROOT));
  });

  test('covers every non-core skill with valid metadata and zero gbrain skill-resolver routing', () => {
    const registry = loadSkillPacks(ROOT);
    const allSkills = listAllPackSkills(registry);
    const manifest = buildOptInManifest(ROOT);

    expect(manifest.schema_version).toBe(1);
    expect(manifest.source).toBe('garrytan/gstack');
    expect(manifest.routing).toBe('explicit-opt-in');
    expect(manifest.default_pack).toBe('core');
    expect(manifest.core_skills).toEqual(EXPECTED_CORE_10);
    expect(manifest.skills.length).toBe(allSkills.size - EXPECTED_CORE_10.length);

    const coreSet = new Set(EXPECTED_CORE_10);
    for (const entry of manifest.skills) {
      expect(coreSet.has(entry.dir)).toBe(false);
      expect(entry.name.length).toBeGreaterThan(0);
      expect(entry.description.length).toBeGreaterThan(0);
      expect(Object.hasOwn(manifest.packs, entry.pack)).toBe(true);
      expect(fs.existsSync(path.join(ROOT, entry.path))).toBe(true);
      expect(fs.existsSync(path.join(ROOT, entry.template_path))).toBe(true);
    }

    const combinedRaw = fs.readFileSync(path.join(ROOT, SKILL_PACKS_FILE), 'utf-8')
      + fs.readFileSync(path.join(ROOT, OPT_IN_MANIFEST_FILE), 'utf-8');
    expect(combinedRaw).not.toMatch(/skill[_-]?resolver|gbrain[_-]?route|resolver[_-]?route/i);
  });
});

describe('lean hot-path preamble stub and full reference (Item 2a)', () => {
  test('loadouts.json sets default lean across every model rung while keeping full as opt-in', () => {
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'modules/loadouts.json'), 'utf-8'));
    for (const rung of ['frontier', 'strong', 'mid', 'light', 'unknown']) {
      expect(raw.default[rung]).toBe('lean');
    }
    expect(raw.loadouts.lean.preamble_mode).toBe('lean');
    expect(raw.loadouts.full.preamble_mode).toBe('full');
  });

  test('generateHotPathPreambleStub stays <= 1,400 bytes across every host', () => {
    expect(HOT_PATH_PREAMBLE_MAX_BYTES).toBe(1_400);
    for (const host of ALL_HOST_CONFIGS) {
      const ctx: TemplateContext = {
        tmplPath: 'review/SKILL.md.tmpl',
        skillName: 'review',
        host: host.name,
        paths: HOST_PATHS[host.name],
        preambleTier: 3,
      };
      const stub = generateHotPathPreambleStub(ctx);
      expect(Buffer.byteLength(stub, 'utf-8'), host.name).toBeLessThanOrEqual(HOT_PATH_PREAMBLE_MAX_BYTES);
      expect(stub, host.name).toContain(FULL_PREAMBLE_REFERENCE_PATH);
    }
  });

  test('Claude canonical references/preamble.md and every external host sections/preamble.md stay within their emitted byte caps', () => {
    const claudePreamble = path.join(ROOT, 'references', 'preamble.md');
    expect(fs.existsSync(claudePreamble), claudePreamble).toBe(true);
    const claudeContent = fs.readFileSync(claudePreamble, 'utf-8');
    expect(Buffer.byteLength(claudeContent, 'utf-8'), claudePreamble).toBeLessThanOrEqual(HOT_PATH_PREAMBLE_MAX_BYTES);
    expect(claudeContent, claudePreamble).toContain(FULL_PREAMBLE_REFERENCE_PATH);
    for (const entry of fs.readdirSync(ROOT, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'test') continue;
      const legacy = path.join(ROOT, entry.name, 'sections', 'preamble.md');
      expect(fs.existsSync(legacy), `duplicate Claude legacy ${legacy}`).toBe(false);
    }
    const hostEntries: Array<{ base: string; cap: number }> = ALL_HOST_CONFIGS
      .filter(h => h.name !== 'claude')
      .map(h => ({
        base: path.join(ROOT, h.hostSubdir, 'skills'),
        cap: HOT_PATH_PREAMBLE_MAX_BYTES + (h.usesEnvVars ? PRELUDE_BYTE_BUDGET : 0) + (h.name === 'gemini' ? HOT_PATH_GEMINI_OVERLAY_MAX_BYTES : 0),
      }));
    let checked = 1;
    for (const { base, cap } of hostEntries) {
      if (!fs.existsSync(base)) continue;
      let hostChecked = 0;
      for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const preambleFile = path.join(base, entry.name, 'sections', 'preamble.md');
        if (!fs.existsSync(preambleFile)) continue;
        const content = fs.readFileSync(preambleFile, 'utf-8');
        expect(Buffer.byteLength(content, 'utf-8'), preambleFile).toBeLessThanOrEqual(cap);
        expect(content, preambleFile).toContain(FULL_PREAMBLE_REFERENCE_PATH);
        checked++;
        hostChecked++;
      }
      expect(hostChecked, `rendered host ${base} must contain per-skill sections/preamble.md`).toBeGreaterThan(0);
    }
    expect(checked).toBeGreaterThanOrEqual(40);
  });

  test('env-var host sections/preamble.md completion command runs self-contained in a fresh shell (env -i, set -u)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-preamble-fresh-'));
    try {
      for (const host of ALL_HOST_CONFIGS.filter(h => h.usesEnvVars)) {
        const preambleFile = path.join(ROOT, host.hostSubdir, 'skills', 'gstack-review', 'sections', 'preamble.md');
        if (!fs.existsSync(preambleFile)) continue;
        const content = fs.readFileSync(preambleFile, 'utf-8');
        const m = content.match(/```bash\n([\s\S]*?)\n```/);
        expect(m, `${host.name} missing fenced gstack-skill-end block`).not.toBeNull();
        const fence = m![1];
        expect(fence, host.name).toContain('GSTACK_BIN=$GSTACK_ROOT/bin');
        const home = path.join(tmp, host.name, 'home');
        const globalRoot = path.join(home, host.name === 'codex' ? '.codex/skills/gstack' : host.globalRoot);
        fs.mkdirSync(path.join(globalRoot, 'bin'), { recursive: true });
        fs.mkdirSync(path.join(globalRoot, 'lib'), { recursive: true });
        const marker = path.join(tmp, `${host.name}-called.txt`);
        fs.writeFileSync(
          path.join(globalRoot, 'bin', 'gstack-skill-end'),
          `#!/bin/sh\nprintf '%s\n' "$*" > "${marker}"\n`,
          { mode: 0o755 },
        );
        const outside = path.join(tmp, host.name, 'outside');
        fs.mkdirSync(outside, { recursive: true });
        const r = spawnSync('bash', ['-uc', fence], {
          cwd: outside,
          encoding: 'utf-8',
          timeout: 15_000,
          env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home },
        });
        expect(r.status, `${host.name}: ${r.stderr}`).toBe(0);
        expect(fs.readFileSync(marker, 'utf-8').trim()).toContain('--skill SKILL_NAME --outcome OUTCOME');
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('references/preamble-full.md exists and holds the off-hot-path full preamble sections', () => {
    const fullRef = fs.readFileSync(path.join(ROOT, FULL_PREAMBLE_REFERENCE_PATH), 'utf-8');
    for (const heading of [
      '## AskUserQuestion Format',
      '## Voice',
      '## Context Recovery',
      '## Completeness Principle',
      '## Search Before Building',
      '## Operational Self-Improvement',
      '## Telemetry (run last)',
      '## Plan Status Footer',
    ]) {
      expect(fullRef).toContain(heading);
    }
  });

  test('gstack-skill-packs.sh rejects shell globbing patterns like q? or * from repo root', () => {
    for (const fn of ['gstack_packs_validate_packs', 'gstack_packs_validate_includes']) {
      for (const pat of ['q?', '*', '[a-z]*']) {
        const r = spawnSync('bash', ['-c', `. "$1" && ${fn} "$2" "$3"`, '_', path.join(ROOT, 'bin', 'gstack-skill-packs.sh'), path.join(ROOT, 'packs', 'skill-packs.json'), pat], {
          cwd: ROOT, encoding: 'utf8', timeout: 15_000,
        });
        expect(r.status, `${fn}(${pat})`).not.toBe(0);
      }
    }
  });

  test('lean preamble emits real telemetry enum + --used-browse, unquoted opt-in descriptions, and host-rewritten preamble-full.md', () => {
    const reviewPreamble = fs.readFileSync(path.join(ROOT, 'references', 'preamble.md'), 'utf8');
    expect(reviewPreamble).toContain('gstack-skill-end');
    expect(reviewPreamble).toContain('--outcome success|error|abort|unknown');
    expect(reviewPreamble).toContain('--used-browse yes|no');
    expect(reviewPreamble).toContain('~/.claude/skills/gstack/bin/gstack-paths --get GSTACK_STATE_ROOT');
    expect(reviewPreamble).not.toContain('`bin/gstack-paths');
    const codexPreamble = fs.readFileSync(path.join(ROOT, '.agents', 'skills', 'gstack-review', 'sections', 'preamble.md'), 'utf8');
    expect(codexPreamble).toContain('$GSTACK_BIN/gstack-paths --get GSTACK_STATE_ROOT');
    expect(reviewPreamble).not.toContain('--outcome <status>');
    expect(reviewPreamble).toContain('CONDUCTOR_SESSION: true');
    expect(reviewPreamble).toContain('QUESTION_TUNING: true');
    expect(reviewPreamble).toContain('headless');
    const rootRouter = fs.readFileSync(path.join(ROOT, 'SKILL.md'), 'utf8');
    expect(rootRouter).toContain('./setup --pack <pack>');
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, OPT_IN_MANIFEST_FILE), 'utf8'));
    for (const entry of manifest.skills) {
      expect(entry.description.startsWith('"'), entry.dir).toBe(false);
    }
    const codexRef = path.join(ROOT, '.agents', 'skills', 'gstack', FULL_PREAMBLE_REFERENCE_PATH);
    if (fs.existsSync(codexRef)) {
      expect(fs.readFileSync(codexRef, 'utf8')).not.toContain('~/.claude/skills/gstack');
    }
    const siblingDesign = path.join(ROOT, '.agents', 'skills', 'gstack-autoplan', 'plan-design-review.md');
    if (fs.existsSync(siblingDesign)) {
      expect(fs.readFileSync(siblingDesign, 'utf8')).toContain('installed `gstack-autoplan` SKILL.md directory');
    }
  });

  test('implicit default Codex stays lean while explicit Sol/Astra/Claude model pins carry their overlay', () => {
    const codexDefaultModel = resolveModel(newestModel('astra'))!;
    const implicitDefaultCodex = generateSharedPreambleFile({
      skillName: 'review',
      tmplPath: 'review/SKILL.md.tmpl',
      host: 'codex',
      paths: HOST_PATHS.codex,
      preambleTier: 3,
      model: codexDefaultModel,
      explicitModel: false,
    });
    expect(Buffer.byteLength(implicitDefaultCodex, 'utf-8')).toBeLessThanOrEqual(HOT_PATH_PREAMBLE_MAX_BYTES);
    expect(implicitDefaultCodex).not.toContain('Model-Specific Behavioral Patch');

    // Explicit gpt-6.2-sol resolves to normalized family 'gpt' (matching hostDefault),
    // yet must still emit its requested Model-Specific Behavioral Patch when explicitModel=true.
    const explicitSol = generateSharedPreambleFile({
      skillName: 'review',
      tmplPath: 'review/SKILL.md.tmpl',
      host: 'codex',
      paths: HOST_PATHS.codex,
      preambleTier: 3,
      model: resolveModel('gpt-6.2-sol')!,
      explicitModel: true,
    });
    expect(explicitSol).toContain('Model-Specific Behavioral Patch (gpt)');

    const explicitAstra = generateSharedPreambleFile({
      skillName: 'review',
      tmplPath: 'review/SKILL.md.tmpl',
      host: 'codex',
      paths: HOST_PATHS.codex,
      preambleTier: 3,
      model: codexDefaultModel,
      explicitModel: true,
    });
    expect(explicitAstra).toContain('Model-Specific Behavioral Patch (gpt-6-astra)');

    const solCodex = generateSharedPreambleFile({
      skillName: 'review',
      tmplPath: 'review/SKILL.md.tmpl',
      host: 'codex',
      paths: HOST_PATHS.codex,
      preambleTier: 3,
      model: 'gpt-5.6-sol',
      explicitModel: true,
    });
    expect(solCodex).toContain('Model-Specific Behavioral Patch (gpt-5.6-sol)');

    const claudeOnCodex = generateSharedPreambleFile({
      skillName: 'review',
      tmplPath: 'review/SKILL.md.tmpl',
      host: 'codex',
      paths: HOST_PATHS.codex,
      preambleTier: 3,
      model: 'claude',
      explicitModel: true,
    });
    expect(claudeOnCodex).toContain('Model-Specific Behavioral Patch (claude)');

    // Generic --host claude --model claude stays lean and byte-identical to unpinned Claude,
    // while explicit non-default Claude pins (--claude-model claude-fable-5-2) still emit their overlay.
    const genericClaude = generateSharedPreambleFile({
      skillName: 'review',
      tmplPath: 'review/SKILL.md.tmpl',
      host: 'claude',
      paths: HOST_PATHS.claude,
      preambleTier: 3,
      model: 'claude',
      explicitModel: true,
    });
    expect(Buffer.byteLength(genericClaude, 'utf-8')).toBeLessThanOrEqual(HOT_PATH_PREAMBLE_MAX_BYTES);
    expect(genericClaude).not.toContain('Model-Specific Behavioral Patch');

    const fableClaude = generateSharedPreambleFile({
      skillName: 'review',
      tmplPath: 'review/SKILL.md.tmpl',
      host: 'claude',
      paths: HOST_PATHS.claude,
      preambleTier: 3,
      model: resolveModel('claude-fable-5-2')!,
      explicitModel: true,
    });
    expect(fableClaude).toContain('Model-Specific Behavioral Patch (fable-5)');

    // Default --host gemini (explicitModel=false) inherently runs Gemini models and emits
    // the Gemini overlay on the hot path within the combined base + Gemini overlay cap.
    const defaultGeminiCtx: TemplateContext = {
      skillName: 'review',
      tmplPath: 'review/SKILL.md.tmpl',
      host: 'gemini',
      paths: HOST_PATHS.gemini,
      preambleTier: 3,
      model: 'gemini',
      explicitModel: false,
    };
    expect(shouldAppendHotPathOverlay(defaultGeminiCtx)).toBe(true);
    const defaultGemini = generateSharedPreambleFile(defaultGeminiCtx);
    expect(defaultGemini).toContain('Model-Specific Behavioral Patch (gemini)');
    expect(defaultGemini).toContain('never overrides `/review` verification depth');
    expect(Buffer.byteLength(defaultGemini, 'utf-8')).toBeLessThanOrEqual(
      HOT_PATH_PREAMBLE_MAX_BYTES + HOT_PATH_GEMINI_OVERLAY_MAX_BYTES,
    );
  });
});

describe('skill permission manifest', () => {
  const KNOWN_TOOLS = new Set([
    'Agent',
    'AskUserQuestion',
    'Bash',
    'Edit',
    'Glob',
    'Grep',
    'Read',
    'WebSearch',
    'Write',
  ]);
  const SCOPED_BASH_RE = /^Bash\([A-Za-z0-9_~.\/-]+(?::\*)?\)$/;
  const LOAD_INJECT_GRANT = 'Bash(~/.claude/skills/gstack/bin/gstack-skill-load:*)';
  const SENSITIVE_MUTATING_SKILLS = ['ship', 'land-and-deploy', 'modernize', 'careful', 'freeze', 'guard', 'unfreeze'];
  const READ_ONLY_SKILLS = ['merge-queue', 'landing-report', 'deslop-shared-libs', 'port', 'scrape'];

  function parseFrontmatter(filePath: string): { allowedTools: string[] | null; sensitive: string | null } {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
    const end = raw.indexOf('\n---', 4);
    const fm = end > 0 ? raw.slice(0, end) : '';
    const toolsMatch = /^allowed-tools:\s*\n((?:[ \t]+-[ \t]+.+\n?)+)/m.exec(fm);
    const allowedTools = toolsMatch
      ? toolsMatch[1]!.split('\n').map(l => l.replace(/^[ \t]+-[ \t]+/, '').trim()).filter(Boolean)
      : null;
    const sensMatch = /^sensitive:\s*(.+)$/m.exec(fm);
    return { allowedTools, sensitive: sensMatch ? sensMatch[1]!.trim() : null };
  }

  test('every skill template and rendered SKILL.md declares valid least-privilege allowed-tools and strict sensitive flags', () => {
    const skillDirs = fs.readdirSync(ROOT, { withFileTypes: true })
      .filter(d => d.isDirectory() && fs.existsSync(path.join(ROOT, d.name, 'SKILL.md.tmpl')))
      .map(d => d.name)
      .sort();
    expect(skillDirs.length).toBeGreaterThanOrEqual(60);

    for (const listed of [...SENSITIVE_MUTATING_SKILLS, ...READ_ONLY_SKILLS]) {
      expect(skillDirs, `manifest list entry ${listed} must match an existing skill dir`).toContain(listed);
    }

    const targets = ['.', ...skillDirs];
    for (const dir of targets) {
      const tmplPath = path.join(ROOT, dir, 'SKILL.md.tmpl');
      const renderedPath = path.join(ROOT, dir, 'SKILL.md');
      const tmpl = parseFrontmatter(tmplPath);
      expect(tmpl.allowedTools, `${dir}/SKILL.md.tmpl must declare allowed-tools`).not.toBeNull();
      expect(tmpl.allowedTools!.length, `${dir}/SKILL.md.tmpl allowed-tools must be non-empty`).toBeGreaterThan(0);
      expect(new Set(tmpl.allowedTools!).size, `${dir}/SKILL.md.tmpl must not duplicate allowed-tools`).toBe(tmpl.allowedTools!.length);

      for (const tool of tmpl.allowedTools!) {
        const ok = KNOWN_TOOLS.has(tool) || SCOPED_BASH_RE.test(tool);
        expect(ok, `${dir}/SKILL.md.tmpl has unrecognized or wildcard allowed-tools entry: ${tool}`).toBe(true);
      }

      if (tmpl.sensitive !== null) {
        expect(['true', 'false'].includes(tmpl.sensitive), `${dir}/SKILL.md.tmpl sensitive must be true or false, got ${tmpl.sensitive}`).toBe(true);
      }

      if (SENSITIVE_MUTATING_SKILLS.includes(dir)) {
        expect(tmpl.sensitive, `${dir} must declare sensitive: true`).toBe('true');
      }

      if (READ_ONLY_SKILLS.includes(dir)) {
        expect(tmpl.allowedTools!.includes('Write'), `read-only skill ${dir} must not grant Write`).toBe(false);
        expect(tmpl.allowedTools!.includes('Edit'), `read-only skill ${dir} must not grant Edit`).toBe(false);
      }

      if (dir === 'claude-code') {
        expect(fs.existsSync(renderedPath), 'claude-code is skipped on Claude host (hosts/claude.ts skipSkills)').toBe(false);
        continue;
      }
      expect(fs.existsSync(renderedPath), `${dir}/SKILL.md must exist`).toBe(true);
      const rendered = parseFrontmatter(renderedPath);
      expect(rendered.allowedTools, `${dir}/SKILL.md must declare allowed-tools`).not.toBeNull();
      const extraTools = rendered.allowedTools!.filter(t => !tmpl.allowedTools!.includes(t));
      expect(extraTools.every(t => t === LOAD_INJECT_GRANT), `${dir}/SKILL.md added unexpected allowed-tools: ${extraTools.join(', ')}`).toBe(true);
    }
  });
});
