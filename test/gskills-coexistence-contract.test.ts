/**
 * Side-by-side gskills + gstack core coexistence contract suite.
 *
 * Offline by default (deterministic, zero network calls):
 *   1. core +0 passive token & read-only packs/ manifest contract.
 *   2. ./setup (Claude + Codex) & installs.tsv ownership isolation with
 *      pre-existing gskills skills, hooks, and GSKILLS_STATE_ROOT.
 *   3. Codex 0.170+ hooks.json strict schema safety & trust-index stability.
 *   4. /guard & destructive-guard-hook isolation from gskills guard.
 *
 * Opt-in live verification against the pinned public @gskills/core@1.0.0
 * release tarball (SHA-256 + SRI verified) when
 * GSTACK_LIVE_GSKILLS_COEXISTENCE=1 is set.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { bunIsolationArgs } from '../lib/bun-isolation';
import {
  DEFAULT_PACK,
  FULL_PACK,
  OPT_IN_MANIFEST_FILE,
  SKILL_PACKS_FILE,
  listAllPackSkills,
  loadSkillPacks,
  renderOptInManifestJson,
  resolveSkillPacks,
  validateSkillPacksRegistry,
  type OptInManifest,
} from '../lib/skill-packs';
import { SWITCH_DEFAULT, readSkillSwitch } from '../lib/skill-route';
import { resolveStateRoot } from '../lib/state-root';
import { ASK_NOTE } from '../hosts/claude/hooks/destructive-guard-hook.ts';
import { CODEX_ASK_NOTE } from '../hosts/codex/hooks/codex-destructive-guard-hook.ts';
import {
  cleanupFixtures,
  cleanupSeed,
  makeFixture,
  makeSource,
  put,
  registryRows,
  ROOT,
  runSetup,
  tree,
} from './helpers/install-fixture';

const EXPECTED_CORE = [
  'office-hours',
  'autoplan',
  'plan-ceo-review',
  'plan-eng-review',
  'review',
  'ship',
  'land-and-deploy',
  'captain',
  'benchmark',
  'ci-audit',
  'careful',
  'freeze',
  'unfreeze',
] as const;

const HOOK_BIN = path.join(ROOT, 'bin', 'gstack-settings-hook');
const CLAUDE_GUARD_SHIM = path.join(ROOT, 'hosts', 'claude', 'hooks', 'destructive-guard-hook');
const CODEX_GUARD_SHIM = path.join(ROOT, 'hosts', 'codex', 'hooks', 'codex-destructive-guard-hook');

const GSKILLS_CORE_TARBALL_URL =
  'https://github.com/garrytan/gskills/releases/download/v1.0.0/gskills-core-1.0.0.tgz';
const GSKILLS_CORE_TARBALL_SHA256 =
  '4a08cf90bdb7a3965f776460d3e69180c089da891b03686633b2ac8db2c0879e';
const GSKILLS_CORE_TARBALL_SRI =
  'sha512-2m0Hf5wwZXy+0kfm1fO8+vnDLs4D9HZUhfnTXsRB+uN7xytXE4IexcUhGGQgLu6LAXqUrZdC86kTwwAVbwj/1w==';

const LIVE_GSKILLS_ENABLED = process.env.GSTACK_LIVE_GSKILLS_COEXISTENCE === '1';

const extraTempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  extraTempDirs.push(dir);
  return dir;
}

afterEach(() => {
  cleanupFixtures();
  for (const dir of extraTempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  cleanupSeed();
});

// ─── Codex 0.170+ strict schema validator (codex-rs + @gskills/core parity) ──

const CODEX_0170_EVENTS = new Set([
  'PreModelRequest',
  'PostModelRequest',
  'PreToolUse',
  'PermissionRequest',
  'PostToolUse',
  'PreCompact',
  'PostCompact',
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'SubagentStart',
  'SubagentStop',
  'Stop',
  'Interrupt',
]);

const CODEX_0170_HANDLER_FIELDS: Record<string, readonly string[]> = {
  command: [
    'command',
    'commandWindows',
    'command_windows',
    'timeout',
    'async',
    'statusMessage',
    'additionalContextLimit',
  ],
  mcp_tool: ['server', 'tool', 'input', 'timeout', 'statusMessage'],
  prompt: [],
  agent: [],
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function isTomlCompatibleValue(v: unknown): boolean {
  if (v === null) return false;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return false;
    if (Number.isInteger(v) && !Number.isSafeInteger(v)) return false;
    return true;
  }
  if (Array.isArray(v)) return v.every(isTomlCompatibleValue);
  if (isPlainObject(v)) return Object.values(v).every(isTomlCompatibleValue);
  return typeof v === 'string' || typeof v === 'boolean';
}

function assertCodex0170HooksSchema(doc: unknown): void {
  expect(isPlainObject(doc)).toBe(true);
  const top = doc as Record<string, unknown>;
  for (const k of Object.keys(top)) {
    expect(['description', 'hooks']).toContain(k);
  }
  if (top.description !== undefined && top.description !== null) {
    expect(typeof top.description).toBe('string');
  }
  if (top.hooks === undefined) return;
  expect(isPlainObject(top.hooks)).toBe(true);
  for (const [event, groups] of Object.entries(top.hooks as Record<string, unknown>)) {
    expect(CODEX_0170_EVENTS.has(event), `unknown Codex event: ${event}`).toBe(true);
    expect(Array.isArray(groups), `groups for ${event} must be an array`).toBe(true);
    for (const group of groups as unknown[]) {
      expect(isPlainObject(group)).toBe(true);
      const g = group as Record<string, unknown>;
      for (const k of Object.keys(g)) {
        expect(['matcher', 'hooks'], `unknown Codex group key: ${k}`).toContain(k);
      }
      if (g.matcher !== undefined && g.matcher !== null) {
        expect(typeof g.matcher).toBe('string');
      }
      if (g.hooks === undefined) continue;
      expect(Array.isArray(g.hooks)).toBe(true);
      for (const handler of g.hooks as unknown[]) {
        expect(isPlainObject(handler)).toBe(true);
        const h = handler as Record<string, unknown>;
        expect(typeof h.type).toBe('string');
        const allowedFields = CODEX_0170_HANDLER_FIELDS[h.type as string];
        expect(allowedFields, `unknown Codex handler type: ${String(h.type)}`).toBeDefined();
        for (const k of Object.keys(h)) {
          expect(['type', ...allowedFields!], `unknown Codex handler key: ${k}`).toContain(k);
        }
        if (h.type === 'command') {
          expect(typeof h.command).toBe('string');
        }
        if (h.type === 'mcp_tool') {
          expect(typeof h.server, 'mcp_tool requires string server').toBe('string');
          expect(typeof h.tool, 'mcp_tool requires string tool').toBe('string');
          if (h.input !== undefined) {
            expect(isPlainObject(h.input), 'mcp_tool.input must be a plain object').toBe(true);
            expect(isTomlCompatibleValue(h.input), 'mcp_tool.input must be TOML-compatible').toBe(true);
          }
        }
        for (const numKey of ['timeout', 'additionalContextLimit']) {
          if (h[numKey] !== undefined) {
            expect(
              typeof h[numKey] === 'number' && Number.isSafeInteger(h[numKey]) && (h[numKey] as number) >= 0,
              `${numKey} must be a non-negative safe integer`,
            ).toBe(true);
          }
        }
        if (h.async !== undefined) expect(typeof h.async).toBe('boolean');
        for (const strKey of ['commandWindows', 'command_windows', 'statusMessage']) {
          if (h[strKey] !== undefined) expect(typeof h[strKey]).toBe('string');
        }
      }
    }
  }
}

interface HookGroup {
  matcher?: string;
  _gstack_source?: string;
  hooks?: Array<{ type: string; command?: string; timeout?: number; [k: string]: unknown }>;
}

interface HooksDoc {
  description?: string;
  enabledPlugins?: Record<string, boolean>;
  permissions?: { ask?: string[]; allow?: string[]; deny?: string[] };
  hooks?: Record<string, HookGroup[]>;
}

function shellQuote(s: string): string {
  return "'" + s.replaceAll("'", "'\\''") + "'";
}

function buildGskillsHookCommand(opts: {
  gskillsHome: string;
  gskillsStateRoot: string;
  gskillsApp: string;
  subcommand: 'user-prompt' | 'session-start' | 'post-tool-use' | 'guard';
  harness: 'claude-code' | 'codex';
}): string {
  const isoFlags = bunIsolationArgs();
  const script =
    opts.subcommand === 'guard'
      ? path.join(opts.gskillsApp, 'hooks', 'gskills-guard.mjs')
      : path.join(opts.gskillsApp, 'hooks', 'gskills-hook.mjs');
  const tail =
    opts.subcommand === 'guard'
      ? ['--harness', opts.harness]
      : [opts.subcommand, '--harness', opts.harness];
  return (
    'env ' +
    [
      'GSKILLS_HOME=' + opts.gskillsHome,
      'GSKILLS_STATE_ROOT=' + opts.gskillsStateRoot,
      process.execPath,
      ...isoFlags,
      script,
      ...tail,
    ]
      .map(shellQuote)
      .join(' ')
  );
}

function listInstalledClaudeGstackSkills(skillsDir: string, ignore: Set<string>): string[] {
  return fs
    .readdirSync(skillsDir)
    .filter(name => !ignore.has(name))
    .filter(name => {
      const p = path.join(skillsDir, name);
      return fs.lstatSync(p).isSymbolicLink() || fs.existsSync(path.join(p, 'SKILL.md'));
    })
    .sort();
}

function expectedCoreInstalledNames(): string[] {
  const names = new Set<string>(EXPECTED_CORE.map(s => (s === 'ship' ? 'gstack-ship' : s)));
  names.add('gstack-upgrade');
  return [...names].sort();
}

function expectedCodexCoreInstalledNames(): string[] {
  const names = new Set<string>(EXPECTED_CORE.map(s => `gstack-${s}`));
  names.add('gstack-use-when-goal-has-budget-or-spending-limit'); // /captain's second name in Codex
  names.add('gstack-upgrade');
  return [...names].sort();
}

function setupCoexistenceFixture() {
  const f = makeFixture();
  const gstackStateRoot = path.join(f.dir, 'gstack-state');
  const gskillsHome = path.join(f.dir, 'gskills-home');
  const gskillsStateRoot = path.join(f.dir, 'gskills-state');
  const gskillsApp = path.join(f.dir, 'gskills-app');
  const codexHome = path.join(f.home, '.codex');
  const claudeDir = path.join(f.home, '.claude');

  put(path.join(gstackStateRoot, 'config.yaml'), 'telemetry: off\nartifacts_sync: off\n');

  // Stub codex >= 0.170.0 so ./setup --host codex exercises real Codex hook wiring.
  put(path.join(f.commands, 'codex'), '#!/usr/bin/env bash\necho "codex-cli 0.171.0"\n', 0o755);

  // Pre-existing gskills app dispatcher & guard scripts.
  put(path.join(gskillsApp, 'hooks', 'gskills-hook.mjs'), '#!/usr/bin/env node\nprocess.exit(0);\n', 0o755);
  put(path.join(gskillsApp, 'hooks', 'gskills-guard.mjs'), '#!/usr/bin/env node\nprocess.exit(0);\n', 0o755);

  // Pre-existing gskills state root artifacts.
  put(
    path.join(gskillsStateRoot, 'config.json'),
    JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['claude-code', 'codex'] } } }, null, 2) + '\n',
  );
  put(
    path.join(gskillsStateRoot, 'guard.json'),
    JSON.stringify({ version: 1, lockedTools: ['mcp__gmail__send_email', 'mcp__slack__post_message'] }, null, 2) + '\n',
  );
  put(path.join(gskillsStateRoot, 'skill-surfaced.json'), JSON.stringify({ v: 1, skills: { 'gskills-writing': 3 } }) + '\n');
  put(path.join(gskillsStateRoot, 'skill-activated.json'), JSON.stringify({ v: 1, skills: { 'gskills-writing': 2 } }) + '\n');
  put(path.join(gskillsStateRoot, 'skill-index', 'router-spend.json'), JSON.stringify({ v: 1, day: '2026-12-06', charged_usd: 0.04 }) + '\n');

  // Pre-existing gskills skills (Claude plugin + user skill + Codex skill).
  put(
    path.join(claudeDir, 'skills', 'gskills-writing', 'SKILL.md'),
    '---\nname: gskills-writing\ndescription: Pre-existing gskills skill\n---\n# gskills-writing\n',
  );
  put(
    path.join(claudeDir, 'plugins', 'marketplaces', 'gsk-local', 'skills', 'gskills-writing', 'SKILL.md'),
    '---\nname: gsk:gskills-writing\n---\n# Plugin skill\n',
  );
  put(
    path.join(codexHome, 'skills', 'gskills-writing', 'SKILL.md'),
    '---\nname: gskills-writing\ndescription: Pre-existing Codex gskills skill\n---\n# gskills-writing\n',
  );

  // Pre-existing Claude settings.json with gskills UserPromptSubmit, SessionStart, PostToolUse (Skill), and PreToolUse (gskills guard).
  const claudeUserPromptCmd = buildGskillsHookCommand({
    gskillsHome,
    gskillsStateRoot,
    gskillsApp,
    subcommand: 'user-prompt',
    harness: 'claude-code',
  });
  const claudeSessionStartCmd = buildGskillsHookCommand({
    gskillsHome,
    gskillsStateRoot,
    gskillsApp,
    subcommand: 'session-start',
    harness: 'claude-code',
  });
  const claudePostToolUseCmd = buildGskillsHookCommand({
    gskillsHome,
    gskillsStateRoot,
    gskillsApp,
    subcommand: 'post-tool-use',
    harness: 'claude-code',
  });
  const claudePreToolGuardCmd = buildGskillsHookCommand({
    gskillsHome,
    gskillsStateRoot,
    gskillsApp,
    subcommand: 'guard',
    harness: 'claude-code',
  });

  const claudeSettingsFile = path.join(claudeDir, 'settings.json');
  const initialClaudeSettings: HooksDoc = {
    enabledPlugins: { 'gsk@gsk-local': true },
    permissions: { ask: ['mcp__gmail__send_email'] },
    hooks: {
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: claudeUserPromptCmd }] }],
      SessionStart: [{ hooks: [{ type: 'command', command: claudeSessionStartCmd }] }],
      PostToolUse: [{ matcher: 'Skill', hooks: [{ type: 'command', command: claudePostToolUseCmd }] }],
      PreToolUse: [{ matcher: 'mcp__.*', hooks: [{ type: 'command', command: claudePreToolGuardCmd, timeout: 10 }] }],
    },
  };
  put(claudeSettingsFile, JSON.stringify(initialClaudeSettings, null, 2) + '\n');

  // Pre-existing Codex 0.170+ hooks.json & config.toml with gskills router, session-start, and guard.
  const codexUserPromptCmd = buildGskillsHookCommand({
    gskillsHome,
    gskillsStateRoot,
    gskillsApp,
    subcommand: 'user-prompt',
    harness: 'codex',
  });
  const codexSessionStartCmd = buildGskillsHookCommand({
    gskillsHome,
    gskillsStateRoot,
    gskillsApp,
    subcommand: 'session-start',
    harness: 'codex',
  });
  const codexPreToolGuardCmd = buildGskillsHookCommand({
    gskillsHome,
    gskillsStateRoot,
    gskillsApp,
    subcommand: 'guard',
    harness: 'codex',
  });

  const codexHooksFile = path.join(codexHome, 'hooks.json');
  const initialCodexHooks: HooksDoc = {
    hooks: {
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: codexUserPromptCmd }] }],
      SessionStart: [{ hooks: [{ type: 'command', command: codexSessionStartCmd }] }],
      PreToolUse: [{ matcher: 'mcp__.*', hooks: [{ type: 'command', command: codexPreToolGuardCmd, timeout: 10 }] }],
    },
  };
  put(codexHooksFile, JSON.stringify(initialCodexHooks, null, 2) + '\n');

  const codexConfigFile = path.join(codexHome, 'config.toml');
  const initialCodexConfig = [
    'model = "gpt-6.2-sol"',
    '',
    '[mcp_servers."gmail".tools."send_email"] # gskills guard',
    'approval_mode = "prompt"',
    '',
    `[hooks.state."${codexHooksFile}:user_prompt_submit:0:0"]`,
    'trusted_hash = "sha256:gskills-router-pinned"',
    '',
  ].join('\n');
  put(codexConfigFile, initialCodexConfig);

  const src = makeSource(f, path.join(f.dir, 'gstack-src'));
  const env: Record<string, string> = {
    ...f.env,
    CODEX_HOME: codexHome,
    GSTACK_STATE_ROOT: gstackStateRoot,
    GSTACK_HOME: gstackStateRoot,
    GSKILLS_HOME: gskillsHome,
    GSKILLS_STATE_ROOT: gskillsStateRoot,
    GSTACK_NO_ANALYTICS: '1',
    GSTACK_SKIP_GBRAIN_DETECT: '1',
  };

  return {
    f,
    src,
    env,
    gstackStateRoot,
    gskillsHome,
    gskillsStateRoot,
    gskillsApp,
    codexHome,
    claudeDir,
    claudeSettingsFile,
    codexHooksFile,
    codexConfigFile,
    initialClaudeSettings,
    initialCodexHooks,
    initialCodexConfig,
    commands: {
      claudeUserPromptCmd,
      claudeSessionStartCmd,
      claudePostToolUseCmd,
      claudePreToolGuardCmd,
      codexUserPromptCmd,
      codexSessionStartCmd,
      codexPreToolGuardCmd,
    },
  };
}

// ─── 1. core +0 passive token & read-only packs/ manifest contract ────────

describe('gskills coexistence: core +0 passive token & manifest contract', () => {
  test('packs/skill-packs.json and packs/opt-in-manifest.json are valid, acyclic, fresh, and read-only consumable by @gskills/core/packs', () => {
    expect(validateSkillPacksRegistry(ROOT)).toEqual([]);

    const registryRaw = fs.readFileSync(path.join(ROOT, SKILL_PACKS_FILE), 'utf8');
    const optInRaw = fs.readFileSync(path.join(ROOT, OPT_IN_MANIFEST_FILE), 'utf8');
    expect(optInRaw).toBe(renderOptInManifestJson(ROOT));

    const registry = loadSkillPacks(ROOT);
    const optIn = JSON.parse(optInRaw) as OptInManifest;

    // Exact schema contract expected by @gskills/core/packs PackManifestReader.
    expect(registry.schema_version).toBe(1);
    expect(registry.default_pack).toBe(DEFAULT_PACK);
    expect(registry.routing).toBe('explicit-opt-in');
    expect(registry.packs.core?.default).toBe(true);
    expect(registry.packs.core?.includes_packs).toBeUndefined();
    expect(registry.packs.core?.skills).toEqual([...EXPECTED_CORE]);
    expect([...resolveSkillPacks({ packs: DEFAULT_PACK, registry }).enabledSkills].sort()).toEqual(
      [...EXPECTED_CORE].sort(),
    );

    // Acyclicity check across includes_packs graph (DFS).
    const packNames = Object.keys(registry.packs);
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const checkAcyclic = (name: string) => {
      if (visiting.has(name)) throw new Error(`Cycle detected in skill-packs.json at pack "${name}"`);
      if (visited.has(name)) return;
      visiting.add(name);
      const pack = registry.packs[name];
      expect(pack, `referenced pack "${name}" must exist`).toBeDefined();
      for (const child of pack?.includes_packs ?? []) {
        expect(packNames).toContain(child);
        checkAcyclic(child);
      }
      visiting.delete(name);
      visited.add(name);
    };
    for (const name of packNames) checkAcyclic(name);

    // Full pack covers every non-full pack exactly once.
    const fullIncludes = registry.packs[FULL_PACK]?.includes_packs ?? [];
    expect(new Set(fullIncludes).size).toBe(fullIncludes.length);
    expect([...fullIncludes].sort()).toEqual(packNames.filter(p => p !== FULL_PACK).sort());

    // Opt-in manifest cross-consistency with registry (matches @gskills/core/packs invariants).
    expect(optIn.schema_version).toBe(1);
    expect(optIn.source).toBe('garrytan/gstack');
    expect(optIn.routing).toBe('explicit-opt-in');
    expect(optIn.default_pack).toBe(DEFAULT_PACK);
    expect(optIn.core_skills).toEqual(registry.packs.core?.skills ?? []);

    const coreSet = new Set(optIn.core_skills);
    const expectedOptInPack = new Map<string, string>();
    for (const [key, pack] of Object.entries(registry.packs)) {
      if (key === FULL_PACK || key === DEFAULT_PACK) continue;
      const optPack = optIn.packs[key];
      expect(optPack, `opt-in manifest missing pack "${key}"`).toBeDefined();
      expect(optPack!.count).toBe(pack.skills?.length ?? 0);
      expect(optPack!.skills).toEqual(pack.skills ?? []);
      for (const skill of pack.skills ?? []) {
        expect(coreSet.has(skill), `opt-in skill "${skill}" overlaps core`).toBe(false);
        expect(expectedOptInPack.has(skill), `duplicate opt-in skill "${skill}"`).toBe(false);
        expectedOptInPack.set(skill, key);
      }
    }

    expect(Object.keys(optIn.packs).length).toBe(fullIncludes.length - 1);
    for (const skill of optIn.skills) {
      expect(skill.dir).toMatch(/^[a-zA-Z0-9_-]+$/);
      expect([`${skill.dir}/SKILL.md`, `${skill.dir}/SKILL.md.tmpl`]).toContain(skill.path);
      expect(skill.template_path).toBe(`${skill.dir}/SKILL.md.tmpl`);
      expect(expectedOptInPack.get(skill.dir)).toBe(skill.pack);
      expect(fs.existsSync(path.join(ROOT, skill.template_path)), skill.template_path).toBe(true);
      expectedOptInPack.delete(skill.dir);
    }
    expect(expectedOptInPack.size).toBe(0);

    // Zero gskills / @gskills/core runtime dependency coupling in package.json or core packs.
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as Record<string, unknown>;
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      const deps = (pkg[section] ?? {}) as Record<string, string>;
      const coupled = Object.keys(deps).filter(k => /gskills|gbrain/i.test(k));
      expect(coupled, `unexpected runtime coupling in package.json ${section}`).toEqual([]);
    }
    expect(registryRaw).not.toContain('@gskills/core');
    expect(listAllPackSkills(registry).size).toBe(optIn.core_skills.length + optIn.skills.length);
  });

  test('gstack defaults keep skill_routing off (single router owner) and state roots independent from GSKILLS_*', () => {
    expect(SWITCH_DEFAULT.skill_routing).toBe('off');
    expect(SWITCH_DEFAULT.destructive_guard).toBe('wipes');

    const base = makeTempDir('gstack-state-iso-');
    const gstackRoot = path.join(base, 'gstack-state');
    const gskillsRoot = path.join(base, 'gskills-state');
    const fakeHome = path.join(base, 'home');
    fs.mkdirSync(gstackRoot, { recursive: true });
    fs.mkdirSync(gskillsRoot, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });

    // Setting GSKILLS_STATE_ROOT / GSKILLS_HOME must never redirect gstack's state root.
    const envWithBoth: NodeJS.ProcessEnv = {
      HOME: fakeHome,
      GSTACK_STATE_ROOT: gstackRoot,
      GSKILLS_STATE_ROOT: gskillsRoot,
      GSKILLS_HOME: gskillsRoot,
    };
    expect(resolveStateRoot(envWithBoth)).toBe(gstackRoot);
    expect(readSkillSwitch('skill_routing', envWithBoth)).toEqual({ on: false, source: 'default' });
    expect(readSkillSwitch('destructive_guard', envWithBoth)).toEqual({ on: true, source: 'default' });

    // Without GSTACK_STATE_ROOT, GSKILLS_STATE_ROOT / GSKILLS_HOME never redirect gstack's fallback.
    const envOnlyGskills: NodeJS.ProcessEnv = {
      HOME: fakeHome,
      GSKILLS_STATE_ROOT: gskillsRoot,
      GSKILLS_HOME: gskillsRoot,
    };
    expect(path.resolve(resolveStateRoot(envOnlyGskills))).toBe(path.resolve(fakeHome, '.gstack'));
  });
});

// ─── 2. ./setup & installs.tsv ownership isolation ───────────────────────────

describe.skipIf(process.platform === 'win32')('gskills coexistence: ./setup & installs.tsv ownership isolation', () => {
  test('running ./setup (Claude + Codex) preserves gskills skills, state root, and hooks, installs core only, isolates installs.tsv, and keeps single UserPromptSubmit router', () => {
    const fx = setupCoexistenceFixture();

    const gskillsStateBefore = tree(fx.gskillsStateRoot);
    const claudeGskillsSkillBefore = tree(path.join(fx.claudeDir, 'skills', 'gskills-writing'));
    const claudePluginsBefore = tree(path.join(fx.claudeDir, 'plugins'));
    const codexGskillsSkillBefore = tree(path.join(fx.codexHome, 'skills', 'gskills-writing'));
    const codexConfigBefore = fs.readFileSync(fx.codexConfigFile, 'utf8');

    // Run default gstack ./setup for Claude Code and Codex.
    const claudeRes = runSetup(fx.f, path.join(fx.src, 'setup'), ['--host', 'claude'], { env: fx.env });
    expect(claudeRes.status, claudeRes.stdout + claudeRes.stderr).toBe(0);

    const codexRes = runSetup(fx.f, path.join(fx.src, 'setup'), ['--host', 'codex'], { env: fx.env });
    expect(codexRes.status, codexRes.stdout + codexRes.stderr).toBe(0);

    // 1. core + gstack-upgrade only on Claude and Codex (+0 passive tokens from opt-in packs).
    const claudeInstalled = listInstalledClaudeGstackSkills(
      path.join(fx.claudeDir, 'skills'),
      new Set(['gstack', '_gstack-command', 'gskills-writing']),
    );
    expect(claudeInstalled).toEqual(expectedCoreInstalledNames());

    const codexInstalled = listInstalledClaudeGstackSkills(
      path.join(fx.codexHome, 'skills'),
      new Set(['gstack', 'gskills-writing']),
    );
    expect(codexInstalled).toEqual(expectedCodexCoreInstalledNames());
    for (const optInSkill of ['setup-gbrain', 'sync-gbrain', 'design-html', 'ios-qa', 'guard', 'browse']) {
      expect(fs.existsSync(path.join(fx.claudeDir, 'skills', optInSkill)), `unexpected opt-in Claude skill: ${optInSkill}`).toBe(false);
      expect(fs.existsSync(path.join(fx.codexHome, 'skills', optInSkill)), `unexpected opt-in Codex skill: ${optInSkill}`).toBe(false);
      expect(fs.existsSync(path.join(fx.codexHome, 'skills', `gstack-${optInSkill}`)), `unexpected prefixed opt-in Codex skill: ${optInSkill}`).toBe(false);
    }

    // 2. Pre-existing gskills skills, plugins, state root, and Codex config.toml are byte-identical.
    expect(tree(fx.gskillsStateRoot)).toEqual(gskillsStateBefore);
    expect(tree(path.join(fx.claudeDir, 'skills', 'gskills-writing'))).toEqual(claudeGskillsSkillBefore);
    expect(tree(path.join(fx.claudeDir, 'plugins'))).toEqual(claudePluginsBefore);
    expect(tree(path.join(fx.codexHome, 'skills', 'gskills-writing'))).toEqual(codexGskillsSkillBefore);
    expect(fs.readFileSync(fx.codexConfigFile, 'utf8')).toBe(codexConfigBefore);
    expect(fs.existsSync(path.join(fx.gskillsStateRoot, 'installs.tsv'))).toBe(false);

    // 3. installs.tsv contains only gstack rows (claude + codex) with exact fixture paths, never gskills paths.
    const rows = registryRows(fx.f, fx.gstackStateRoot);
    expect(rows.map(r => r[0]).sort()).toEqual(['claude', 'codex']);
    const byHost = new Map(rows.map(r => [r[0], r]));
    const claudeRow = byHost.get('claude')!;
    const codexRow = byHost.get('codex')!;
    expect(fs.realpathSync(claudeRow[3]!)).toBe(fs.realpathSync(path.join(fx.claudeDir, 'skills')));
    expect(fs.realpathSync(claudeRow[4]!)).toBe(fs.realpathSync(path.join(fx.claudeDir, 'skills', 'gstack')));
    expect(fs.realpathSync(claudeRow[5]!)).toBe(fs.realpathSync(fx.src));
    expect(fs.realpathSync(codexRow[3]!)).toBe(fs.realpathSync(path.join(fx.codexHome, 'skills')));
    expect(fs.realpathSync(codexRow[4]!)).toBe(fs.realpathSync(path.join(fx.codexHome, 'skills', 'gstack')));
    expect(fs.realpathSync(codexRow[5]!)).toBe(fs.realpathSync(fx.src));
    for (const row of rows) {
      for (const col of [row[3], row[4], row[5]]) {
        expect(col).not.toContain(fx.gskillsStateRoot);
        expect(col).not.toContain(fx.gskillsHome);
        expect(col).not.toContain(fx.gskillsApp);
      }
    }

    // 4. Claude settings.json keeps all gskills hooks, permissions, and plugin state AND stays single-router.
    const claudeDoc = JSON.parse(fs.readFileSync(fx.claudeSettingsFile, 'utf8')) as HooksDoc;
    expect(claudeDoc.enabledPlugins).toEqual({ 'gsk@gsk-local': true });
    expect(claudeDoc.permissions?.ask).toEqual(['mcp__gmail__send_email']);

    // Single UserPromptSubmit router owner: ONLY gskills (gstack skill_routing is off by default).
    expect(claudeDoc.hooks?.UserPromptSubmit).toEqual(fx.initialClaudeSettings.hooks?.UserPromptSubmit);
    expect(JSON.stringify(claudeDoc.hooks?.UserPromptSubmit)).not.toContain('skill-route-hook');
    expect(JSON.stringify(claudeDoc.hooks?.UserPromptSubmit)).not.toContain('gstack-skill-route');

    // gskills SessionStart, PostToolUse (Skill), and PreToolUse (gskills guard) preserved verbatim.
    expect(
      claudeDoc.hooks?.SessionStart?.some(g => g.hooks?.some(h => h.command === fx.commands.claudeSessionStartCmd)),
    ).toBe(true);
    expect(
      claudeDoc.hooks?.PostToolUse?.some(
        g => g.matcher === 'Skill' && g.hooks?.some(h => h.command === fx.commands.claudePostToolUseCmd),
      ),
    ).toBe(true);
    expect(
      claudeDoc.hooks?.PreToolUse?.some(
        g => g.matcher === 'mcp__.*' && g.hooks?.some(h => h.command === fx.commands.claudePreToolGuardCmd),
      ),
    ).toBe(true);

    // gstack's destructive_guard PreToolUse hook coexists beside gskills guard.
    expect(
      claudeDoc.hooks?.PreToolUse?.some(
        g =>
          g._gstack_source === 'gstack-destructive-guard' &&
          g.matcher === 'Bash|PowerShell' &&
          g.hooks?.some(h => h.command?.includes('destructive-guard-hook')),
      ),
    ).toBe(true);

    // 5. Codex hooks.json keeps all gskills entries, conforms strictly to Codex 0.170+, and stays single-router.
    const codexDoc = JSON.parse(fs.readFileSync(fx.codexHooksFile, 'utf8')) as HooksDoc;
    assertCodex0170HooksSchema(codexDoc);
    expect(codexDoc.hooks?.UserPromptSubmit).toEqual(fx.initialCodexHooks.hooks?.UserPromptSubmit);
    expect(JSON.stringify(codexDoc.hooks?.UserPromptSubmit)).not.toContain('codex-skill-route-hook');
    expect(codexDoc.hooks?.SessionStart).toEqual(fx.initialCodexHooks.hooks?.SessionStart);
    expect(codexDoc.hooks?.PreToolUse?.[0]).toEqual(fx.initialCodexHooks.hooks?.PreToolUse?.[0]);
    expect(
      codexDoc.hooks?.PreToolUse?.some(
        g => g.matcher === 'Bash' && g.hooks?.some(h => h.command?.includes('codex-destructive-guard-hook')),
      ),
    ).toBe(true);
    expect(
      codexDoc.hooks?.PreToolUse?.some(
        g => g.matcher === 'apply_patch' && g.hooks?.some(h => h.command?.includes('codex-freeze-hook')),
      ),
    ).toBe(true);

    // 6. Idempotent re-run produces no duplicate hook entries and preserves gskills.
    expect(runSetup(fx.f, path.join(fx.src, 'setup'), ['--host', 'claude'], { env: fx.env }).status).toBe(0);
    expect(runSetup(fx.f, path.join(fx.src, 'setup'), ['--host', 'codex'], { env: fx.env }).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(fx.claudeSettingsFile, 'utf8'))).toEqual(claudeDoc);
    expect(JSON.parse(fs.readFileSync(fx.codexHooksFile, 'utf8'))).toEqual(codexDoc);
    expect(tree(fx.gskillsStateRoot)).toEqual(gskillsStateBefore);

    // 7. Pruning all gstack hooks leaves every gskills hook entry intact on both Claude and Codex.
    const pruneClaude = spawnSync('bash', [HOOK_BIN, 'prune-stale', '--all'], {
      env: { ...fx.env, GSTACK_SETTINGS_FILE: fx.claudeSettingsFile },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(pruneClaude.status, pruneClaude.stdout + pruneClaude.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(fx.claudeSettingsFile, 'utf8'))).toEqual(fx.initialClaudeSettings);

    const pruneCodex = spawnSync('bash', [HOOK_BIN, 'prune-stale', '--all'], {
      env: { ...fx.env, GSTACK_HOOKS_FORMAT: 'codex', GSTACK_SETTINGS_FILE: fx.codexHooksFile },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(pruneCodex.status, pruneCodex.stdout + pruneCodex.stderr).toBe(0);
    const codexAfterPrune = JSON.parse(fs.readFileSync(fx.codexHooksFile, 'utf8')) as HooksDoc;
    assertCodex0170HooksSchema(codexAfterPrune);
    expect(codexAfterPrune).toEqual(fx.initialCodexHooks);
  }, 90_000);
});

// ─── 3. Codex 0.170+ hooks.json schema safety ────────────────────────────────

describe.skipIf(process.platform === 'win32')('gskills coexistence: Codex 0.170+ hooks.json schema safety', () => {
  test('combined gskills + gstack hooks.json conforms strictly to Codex 0.170+ schema, round-trips cleanly, preserves trust indices, and fails closed on unknown keys', () => {
    const dir = makeTempDir('gstack-codex-coexist-');
    const hooksFile = path.join(dir, 'hooks.json');
    const gskillsApp = path.join(dir, 'gskills-app');
    const gstackRuntime = path.join(dir, 'codex-skills', 'gstack');

    const runSettingsHook = (args: string[]) =>
      spawnSync('bash', [HOOK_BIN, ...args], {
        env: {
          PATH: process.env.PATH ?? '',
          HOME: dir,
          GSTACK_HOOKS_FORMAT: 'codex',
          GSTACK_SETTINGS_FILE: hooksFile,
        },
        encoding: 'utf8',
        timeout: 30_000,
      });

    const gskillsRouterCmd = buildGskillsHookCommand({
      gskillsHome: path.join(dir, 'gskills-home'),
      gskillsStateRoot: path.join(dir, 'gskills-state'),
      gskillsApp,
      subcommand: 'user-prompt',
      harness: 'codex',
    });
    const gskillsGuardCmd = buildGskillsHookCommand({
      gskillsHome: path.join(dir, 'gskills-home'),
      gskillsStateRoot: path.join(dir, 'gskills-state'),
      gskillsApp,
      subcommand: 'guard',
      harness: 'codex',
    });

    const seedDoc: HooksDoc = {
      description: 'gskills + gstack coexistence',
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: gskillsRouterCmd }] }],
        PreToolUse: [{ matcher: 'mcp__.*', hooks: [{ type: 'command', command: gskillsGuardCmd, timeout: 10 }] }],
      },
    };
    fs.writeFileSync(hooksFile, JSON.stringify(seedDoc, null, 2) + '\n');

    const guardCmd = path.join(gstackRuntime, 'hosts', 'codex', 'hooks', 'codex-destructive-guard-hook');
    const freezeCmd = path.join(gstackRuntime, 'hosts', 'codex', 'hooks', 'codex-freeze-hook');
    const contractCmd = path.join(gstackRuntime, 'hosts', 'codex', 'hooks', 'codex-skill-contract-stop-hook');

    expect(
      runSettingsHook([
        'ensure-event',
        '--event',
        'PreToolUse',
        '--command',
        guardCmd,
        '--source',
        'gstack-destructive-guard',
        '--matcher',
        'Bash',
        '--timeout',
        '10',
      ]).status,
    ).toBe(0);
    expect(
      runSettingsHook([
        'ensure-event',
        '--event',
        'PreToolUse',
        '--command',
        freezeCmd,
        '--source',
        'gstack-freeze',
        '--matcher',
        'apply_patch',
        '--timeout',
        '10',
      ]).status,
    ).toBe(0);
    expect(
      runSettingsHook([
        'ensure-event',
        '--event',
        'Stop',
        '--command',
        contractCmd,
        '--source',
        'gstack-skill-contract',
        '--timeout',
        '10',
      ]).status,
    ).toBe(0);

    const raw = fs.readFileSync(hooksFile, 'utf8');
    const combined = JSON.parse(raw) as HooksDoc;
    assertCodex0170HooksSchema(combined);
    expect(raw).not.toContain('_gstack_source');
    expect(raw).not.toContain('_gskills');

    // Idempotent round-trip: re-running ensure-event with identical args leaves hooks.json byte-identical.
    const rerunGuard = runSettingsHook([
      'ensure-event',
      '--event',
      'PreToolUse',
      '--command',
      guardCmd,
      '--source',
      'gstack-destructive-guard',
      '--matcher',
      'Bash',
      '--timeout',
      '10',
    ]);
    expect(rerunGuard.status).toBe(0);
    expect((rerunGuard.stdout ?? '') + (rerunGuard.stderr ?? '')).toContain('unchanged');
    expect(fs.readFileSync(hooksFile, 'utf8')).toBe(raw);

    // Sibling gskills entries kept at exact index 0 (preserving Codex hooks.state positional trust hashes).
    expect(combined.hooks?.UserPromptSubmit).toEqual(seedDoc.hooks?.UserPromptSubmit);
    expect(combined.hooks?.PreToolUse?.[0]).toEqual(seedDoc.hooks?.PreToolUse?.[0]);
    expect(combined.hooks?.PreToolUse?.[1]).toEqual({
      matcher: 'Bash',
      hooks: [{ type: 'command', command: guardCmd, timeout: 10 }],
    });
    expect(combined.hooks?.PreToolUse?.[2]).toEqual({
      matcher: 'apply_patch',
      hooks: [{ type: 'command', command: freezeCmd, timeout: 10 }],
    });

    // If a trailing gskills PreToolUse entry sits after gstack's group, removing gstack leaves a
    // placeholder group so the trailing gskills entry keeps its trust index intact.
    const trailingGskillsGuard: HookGroup = {
      matcher: 'mcp__stripe__.*',
      hooks: [{ type: 'command', command: gskillsGuardCmd, timeout: 15 }],
    };
    combined.hooks!.PreToolUse!.push(trailingGskillsGuard);
    fs.writeFileSync(hooksFile, JSON.stringify(combined, null, 2) + '\n');

    expect(runSettingsHook(['remove-source', '--source', 'gstack-destructive-guard']).status).toBe(0);
    const afterRemove = JSON.parse(fs.readFileSync(hooksFile, 'utf8')) as HooksDoc;
    assertCodex0170HooksSchema(afterRemove);
    expect(afterRemove.hooks?.PreToolUse?.[0]).toEqual(seedDoc.hooks?.PreToolUse?.[0]);
    expect(afterRemove.hooks?.PreToolUse?.[1]).toEqual({ hooks: [] });
    expect(afterRemove.hooks?.PreToolUse?.[3]).toEqual(trailingGskillsGuard);

    // Negative control: unknown tag key (_gskills or _gstack_source) fails closed without mutating the file.
    const badDoc = JSON.stringify({
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: gskillsRouterCmd, _gskills: 'skill-resolver' }] }],
      },
    });
    fs.writeFileSync(hooksFile, badDoc);
    const rejected = runSettingsHook([
      'ensure-event',
      '--event',
      'PreToolUse',
      '--command',
      guardCmd,
      '--source',
      'gstack-destructive-guard',
      '--matcher',
      'Bash',
      '--timeout',
      '10',
    ]);
    expect(rejected.status).toBe(3);
    expect(fs.readFileSync(hooksFile, 'utf8')).toBe(badDoc);

    // Negative control: malformed mcp_tool handler (missing server/tool or non-TOML null input) is rejected.
    const malformedMcpDoc = {
      hooks: {
        PreToolUse: [{ matcher: 'mcp__.*', hooks: [{ type: 'mcp_tool' }] }],
      },
    };
    expect(() => assertCodex0170HooksSchema(malformedMcpDoc)).toThrow();
    const nullInputMcpDoc = {
      hooks: {
        PreToolUse: [
          { matcher: 'mcp__.*', hooks: [{ type: 'mcp_tool', server: 'gmail', tool: 'send', input: { bad: null } }] },
        ],
      },
    };
    expect(() => assertCodex0170HooksSchema(nullInputMcpDoc)).toThrow();
    const malformedMcpRaw = JSON.stringify(malformedMcpDoc);
    fs.writeFileSync(hooksFile, malformedMcpRaw);
    const rejectedMcp = runSettingsHook([
      'ensure-event',
      '--event',
      'PreToolUse',
      '--command',
      guardCmd,
      '--source',
      'gstack-destructive-guard',
      '--matcher',
      'Bash',
      '--timeout',
      '10',
    ]);
    expect(rejectedMcp.status).toBe(3);
    expect(fs.readFileSync(hooksFile, 'utf8')).toBe(malformedMcpRaw);
  });
});

// ─── 4. /guard & destructive-guard-hook isolation from gskills guard ─────────

describe('gskills coexistence: /guard & destructive-guard-hook isolation', () => {
  test('/guard frontmatter targets only local shell/file tools and never couples to gskills MCP locks or state', () => {
    const guardSkill = fs.readFileSync(path.join(ROOT, 'guard', 'SKILL.md'), 'utf8');
    const fmEnd = guardSkill.indexOf('\n---\n', 4);
    expect(fmEnd).toBeGreaterThan(0);
    const frontmatter = guardSkill.slice(0, fmEnd);

    for (const tool of ['Bash', 'PowerShell', 'Edit', 'Write', 'NotebookEdit']) {
      expect(frontmatter).toContain(`matcher: "${tool}"`);
    }
    expect(frontmatter).toContain('careful/bin/check-careful.sh');
    expect(frontmatter).toContain('freeze/bin/check-freeze.sh');
    expect(frontmatter).not.toMatch(/mcp__/);
    expect(frontmatter).not.toMatch(/gskills/i);
  });

  test.skipIf(process.platform === 'win32')(
    'destructive-guard-hook (Claude + Codex) enforces its own rules alongside sibling gskills guard state and passes through MCP tools cleanly',
    () => {
      const base = makeTempDir('gstack-guard-coexist-');
      const gstackStateRoot = path.join(base, 'gstack-state');
      const gskillsStateRoot = path.join(base, 'gskills-state');
      const home = path.join(base, 'home');
      fs.mkdirSync(gstackStateRoot, { recursive: true });
      fs.mkdirSync(gskillsStateRoot, { recursive: true });
      fs.mkdirSync(home, { recursive: true });

      // Populate gskills guard config (including an explicit off flag on gskills's side to prove isolation).
      fs.writeFileSync(
        path.join(gskillsStateRoot, 'guard.json'),
        JSON.stringify({ enabled: false, lockedTools: ['mcp__gmail__send_email'] }, null, 2) + '\n',
      );
      fs.writeFileSync(
        path.join(gskillsStateRoot, 'config.json'),
        JSON.stringify({ guard: { enabled: false }, destructive_guard: 'off' }, null, 2) + '\n',
      );
      const gskillsBefore = tree(gskillsStateRoot);
      fs.writeFileSync(path.join(gstackStateRoot, 'config.yaml'), 'destructive_guard: on\n');

      const hookEnv: Record<string, string> = {
        PATH: process.env.PATH ?? '',
        HOME: home,
        GSTACK_STATE_ROOT: gstackStateRoot,
        GSKILLS_STATE_ROOT: gskillsStateRoot,
        GSKILLS_HOME: gskillsStateRoot,
        GSTACK_SESSION_KIND: 'interactive',
      };

      const runHook = (shim: string, payloadObj: Record<string, unknown>, extraEnv: Record<string, string> = {}) => {
        const r = spawnSync('bash', [shim], {
          input: JSON.stringify(payloadObj),
          env: { ...hookEnv, ...extraEnv },
          encoding: 'utf8',
          timeout: 30_000,
        });
        return { code: r.status, stdout: (r.stdout ?? '').trim(), stderr: r.stderr ?? '' };
      };

      // 1. Destructive command triggers Claude ask + Codex deny even though gskills config says off.
      const destructivePayload = {
        session_id: 'coexist-session',
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'rm -rf /var/data' },
      };
      const claudeAsk = runHook(CLAUDE_GUARD_SHIM, destructivePayload);
      expect(claudeAsk.code).toBe(0);
      const claudeAskOut = JSON.parse(claudeAsk.stdout) as {
        hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
      };
      expect(claudeAskOut.hookSpecificOutput.permissionDecision).toBe('ask');
      expect(claudeAskOut.hookSpecificOutput.permissionDecisionReason).toContain(ASK_NOTE);

      const codexDeny = runHook(CODEX_GUARD_SHIM, destructivePayload);
      expect(codexDeny.code).toBe(0);
      const codexDenyOut = JSON.parse(codexDeny.stdout) as {
        hookSpecificOutput: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string };
      };
      expect(codexDenyOut.hookSpecificOutput.hookEventName).toBe('PreToolUse');
      expect(codexDenyOut.hookSpecificOutput.permissionDecision).toBe('deny');
      expect(codexDenyOut.hookSpecificOutput.permissionDecisionReason).toContain(CODEX_ASK_NOTE);

      // 2. Catastrophic command returns deny on both Claude and Codex.
      const catastrophicPayload = {
        session_id: 'coexist-session',
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'rm -rf /' },
      };
      expect(
        (JSON.parse(runHook(CLAUDE_GUARD_SHIM, catastrophicPayload).stdout) as { hookSpecificOutput: { permissionDecision: string } })
          .hookSpecificOutput.permissionDecision,
      ).toBe('deny');
      expect(
        (JSON.parse(runHook(CODEX_GUARD_SHIM, catastrophicPayload).stdout) as { hookSpecificOutput: { permissionDecision: string } })
          .hookSpecificOutput.permissionDecision,
      ).toBe('deny');

      // 3. Safe Bash command & MCP tool calls owned by gskills guard pass through without blocking.
      const safeBash = runHook(CLAUDE_GUARD_SHIM, {
        session_id: 'coexist-session',
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'git status' },
      });
      expect(safeBash.code).toBe(0);
      expect(JSON.parse(safeBash.stdout)).toEqual({});

      const mcpCall = runHook(CLAUDE_GUARD_SHIM, {
        session_id: 'coexist-session',
        hook_event_name: 'PreToolUse',
        tool_name: 'mcp__gmail__send_email',
        tool_input: { to: 'team@example.com', subject: 'hi' },
      });
      expect(mcpCall.code).toBe(0);
      expect(JSON.parse(mcpCall.stdout)).toEqual({});

      // 4. Disabling gstack's destructive_guard in GSTACK_STATE_ROOT silences gstack without touching gskills state.
      fs.writeFileSync(path.join(gstackStateRoot, 'config.yaml'), 'destructive_guard: off\n');
      expect(runHook(CLAUDE_GUARD_SHIM, destructivePayload).stdout).toBe('');
      expect(runHook(CODEX_GUARD_SHIM, destructivePayload).stdout).toBe('');
      expect(tree(gskillsStateRoot)).toEqual(gskillsBefore);
    },
  );
});

// ─── 5. Opt-in live @gskills/core@1.0.0 tarball coexistence verification ───────

interface GskillsCorePacksModule {
  PackManifestReader: {
    read(root: string): {
      registry: {
        schema_version: 1;
        routing: 'explicit-opt-in';
        default_pack: 'core';
        packs: Record<string, { description: string; default?: boolean; skills?: string[]; includes_packs?: string[] }>;
      };
      optIn: {
        schema_version: 1;
        source: 'garrytan/gstack';
        routing: 'explicit-opt-in';
        default_pack: 'core';
        core_skills: string[];
        packs: Record<string, { description: string; count: number; skills: string[] }>;
        skills: Array<{ name: string; dir: string; pack: string; description: string; path: string; template_path: string }>;
      };
    };
  };
}

interface GskillsCoreHookTarget {
  stateRoot?: string;
  home: string;
  app: string;
  bun: string;
}

interface GskillsCoreHooksModule {
  validateCodexHooks(doc: unknown): void;
  hooksWired(file: string, harness: 'codex' | 'claude-code', target: GskillsCoreHookTarget): boolean;
  editClaudeHooks(settings: string, target: GskillsCoreHookTarget, remove?: boolean): void;
  editCodexHooks(hooks: string, config: string, target: GskillsCoreHookTarget, remove?: boolean): void;
}

interface GskillsCorePathsModule {
  gskillsStateRoot(env: NodeJS.ProcessEnv, userHome: string): string;
}

describe(
  'live @gskills/core@1.0.0 tarball coexistence (GSTACK_LIVE_GSKILLS_COEXISTENCE=1)',
  () => {
    const skipLive = !LIVE_GSKILLS_ENABLED || process.platform === 'win32';
    const liveTempDirs: string[] = [];
    let liveLoadPromise: Promise<void> | null = null;
    let packsMod: GskillsCorePacksModule;
    let hooksMod: GskillsCoreHooksModule;
    let pathsMod: GskillsCorePathsModule;
    let verifiedSha256 = '';
    let pkgExports: Record<string, unknown> = {};

    function ensureTarballLoaded(): Promise<void> {
      if (liveLoadPromise) return liveLoadPromise;
      liveLoadPromise = (async () => {
        const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-live-gskills-core-')));
        liveTempDirs.push(tmp);
        const tgzPath = path.join(tmp, 'gskills-core-1.0.0.tgz');
        const consumerDir = path.join(tmp, 'consumer');
        fs.mkdirSync(consumerDir, { recursive: true });

        const res = await fetch(GSKILLS_CORE_TARBALL_URL, { signal: AbortSignal.timeout(30_000) });
        expect(res.ok, `failed to fetch ${GSKILLS_CORE_TARBALL_URL}: HTTP ${res.status}`).toBe(true);
        const bytes = Buffer.from(await res.arrayBuffer());

        verifiedSha256 = createHash('sha256').update(bytes).digest('hex');
        const verifiedSri = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
        expect(verifiedSha256).toBe(GSKILLS_CORE_TARBALL_SHA256);
        expect(verifiedSri).toBe(GSKILLS_CORE_TARBALL_SRI);

        fs.writeFileSync(tgzPath, bytes);
        fs.writeFileSync(
          path.join(consumerDir, 'package.json'),
          JSON.stringify(
            {
              name: 'gstack-coexistence-live-consumer',
              private: true,
              type: 'module',
              dependencies: { '@gskills/core': `file:${tgzPath}` },
            },
            null,
            2,
          ) + '\n',
        );
        const installRes = spawnSync(process.execPath, [...bunIsolationArgs(), 'install', '--production'], {
          cwd: consumerDir,
          encoding: 'utf8',
          timeout: 60_000,
        });
        expect(installRes.status, installRes.stdout + installRes.stderr).toBe(0);

        const pkgDir = path.join(consumerDir, 'node_modules', '@gskills', 'core');
        const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as {
          exports: Record<string, unknown>;
        };
        pkgExports = pkgJson.exports;

        const distDir = path.join(pkgDir, 'dist');
        packsMod = (await import(pathToFileURL(path.join(distDir, 'packs.js')).href)) as GskillsCorePacksModule;
        hooksMod = (await import(pathToFileURL(path.join(distDir, 'hooks.js')).href)) as GskillsCoreHooksModule;
        pathsMod = (await import(pathToFileURL(path.join(distDir, 'paths.js')).href)) as GskillsCorePathsModule;
      })();
      return liveLoadPromise;
    }

    afterAll(() => {
      for (const dir of liveTempDirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    test.skipIf(skipLive)('downloads pinned @gskills/core@1.0.0 tarball, verifies exact SHA-256 + SRI, and reads this checkout packs/ via PackManifestReader read-only', async () => {
      await ensureTarballLoaded();
      for (const subpath of ['./packs', './hooks', './resolver', './safety', './dormancy', './paths']) {
        expect(pkgExports[subpath], `missing subpath export ${subpath}`).toBeDefined();
      }
      expect(verifiedSha256).toBe(GSKILLS_CORE_TARBALL_SHA256);

      const skillPacksBefore = fs.readFileSync(path.join(ROOT, SKILL_PACKS_FILE), 'utf8');
      const optInBefore = fs.readFileSync(path.join(ROOT, OPT_IN_MANIFEST_FILE), 'utf8');

      const { registry, optIn } = packsMod.PackManifestReader.read(ROOT);
      expect(registry.schema_version).toBe(1);
      expect(registry.default_pack).toBe('core');
      expect(registry.routing).toBe('explicit-opt-in');
      expect(registry.packs.core?.skills).toEqual([...EXPECTED_CORE]);
      expect(optIn.source).toBe('garrytan/gstack');
      expect(optIn.core_skills).toEqual([...EXPECTED_CORE]);
      expect(optIn.skills.length).toBeGreaterThanOrEqual(50);

      // Strictly read-only: manifest files untouched.
      expect(fs.readFileSync(path.join(ROOT, SKILL_PACKS_FILE), 'utf8')).toBe(skillPacksBefore);
      expect(fs.readFileSync(path.join(ROOT, OPT_IN_MANIFEST_FILE), 'utf8')).toBe(optInBefore);
    }, 60_000);

    test.skipIf(skipLive)('@gskills/core/paths and lib/state-root resolve independent state roots with zero cross-contamination', async () => {
      await ensureTarballLoaded();
      const base = makeTempDir('gstack-live-paths-');
      const fakeHome = path.join(base, 'home');
      const gstackRoot = path.join(base, 'gstack-root');
      const gskillsRoot = path.join(base, 'gskills-root');
      fs.mkdirSync(fakeHome, { recursive: true });

      const env: NodeJS.ProcessEnv = {
        HOME: fakeHome,
        GSTACK_STATE_ROOT: gstackRoot,
        GSKILLS_STATE_ROOT: gskillsRoot,
      };
      expect(pathsMod.gskillsStateRoot(env, fakeHome)).toBe(gskillsRoot);
      expect(resolveStateRoot(env)).toBe(gstackRoot);
    }, 30_000);

    test.skipIf(skipLive)('bidirectional @gskills/core/hooks (editClaudeHooks + editCodexHooks + validateCodexHooks) + real gstack ./setup coexistence', async () => {
      await ensureTarballLoaded();

      // Direction A: @gskills/core/hooks installs FIRST, then gstack ./setup (Claude + Codex) runs.
      {
        const f = makeFixture();
        const gstackStateRoot = path.join(f.dir, 'gstack-state');
        const gskillsHome = path.join(f.dir, 'gskills-home');
        const gskillsStateRoot = path.join(f.dir, 'gskills-state');
        const gskillsApp = path.join(f.dir, 'gskills-app');
        const codexHome = path.join(f.home, '.codex');
        const claudeSettings = path.join(f.home, '.claude', 'settings.json');
        const codexHooks = path.join(codexHome, 'hooks.json');
        const codexConfig = path.join(codexHome, 'config.toml');

        put(path.join(gstackStateRoot, 'config.yaml'), 'telemetry: off\nartifacts_sync: off\n');
        put(path.join(f.commands, 'codex'), '#!/usr/bin/env bash\necho "codex-cli 0.171.0"\n', 0o755);
        put(path.join(gskillsApp, 'hooks', 'gskills-hook.mjs'), '#!/usr/bin/env node\nprocess.exit(0);\n', 0o755);
        put(path.join(gskillsStateRoot, 'config.json'), JSON.stringify({ skills: { resolver: { enabled: true } } }) + '\n');
        put(codexConfig, 'model = "gpt-6.2-sol"\n');

        const target: GskillsCoreHookTarget = {
          home: gskillsHome,
          stateRoot: gskillsStateRoot,
          app: gskillsApp,
          bun: process.execPath,
        };
        hooksMod.editClaudeHooks(claudeSettings, target);
        hooksMod.editCodexHooks(codexHooks, codexConfig, target);
        expect(hooksMod.hooksWired(claudeSettings, 'claude-code', target)).toBe(true);
        expect(hooksMod.hooksWired(codexHooks, 'codex', target)).toBe(true);

        const gskillsStateBefore = tree(gskillsStateRoot);
        const src = makeSource(f, path.join(f.dir, 'gstack-src'));
        const env: Record<string, string> = {
          ...f.env,
          CODEX_HOME: codexHome,
          GSTACK_STATE_ROOT: gstackStateRoot,
          GSTACK_HOME: gstackStateRoot,
          GSKILLS_HOME: gskillsHome,
          GSKILLS_STATE_ROOT: gskillsStateRoot,
          GSTACK_NO_ANALYTICS: '1',
          GSTACK_SKIP_GBRAIN_DETECT: '1',
        };

        expect(runSetup(f, path.join(src, 'setup'), ['--host', 'claude'], { env }).status).toBe(0);
        expect(runSetup(f, path.join(src, 'setup'), ['--host', 'codex'], { env }).status).toBe(0);

        expect(hooksMod.hooksWired(claudeSettings, 'claude-code', target)).toBe(true);
        expect(hooksMod.hooksWired(codexHooks, 'codex', target)).toBe(true);

        const combinedCodex = JSON.parse(fs.readFileSync(codexHooks, 'utf8')) as HooksDoc;
        expect(() => hooksMod.validateCodexHooks(combinedCodex)).not.toThrow();
        assertCodex0170HooksSchema(combinedCodex);
        expect(combinedCodex.hooks?.UserPromptSubmit).toHaveLength(1);
        expect(JSON.stringify(combinedCodex.hooks?.UserPromptSubmit)).toContain('gskills-hook.mjs');
        expect(JSON.stringify(combinedCodex.hooks?.UserPromptSubmit)).not.toContain('codex-skill-route-hook');
        expect(
          combinedCodex.hooks?.PreToolUse?.some(
            g => g.matcher === 'Bash' && g.hooks?.some(h => h.command?.includes('codex-destructive-guard-hook')),
          ),
        ).toBe(true);

        const combinedClaude = JSON.parse(fs.readFileSync(claudeSettings, 'utf8')) as HooksDoc;
        expect(combinedClaude.hooks?.UserPromptSubmit).toHaveLength(1);
        expect(JSON.stringify(combinedClaude.hooks?.UserPromptSubmit)).toContain('gskills-hook.mjs');
        expect(JSON.stringify(combinedClaude.hooks?.UserPromptSubmit)).not.toContain('skill-route-hook');
        expect(
          combinedClaude.hooks?.PreToolUse?.some(g => g._gstack_source === 'gstack-destructive-guard'),
        ).toBe(true);
        expect(tree(gskillsStateRoot)).toEqual(gskillsStateBefore);
        expect(registryRows(f, gstackStateRoot).map(r => r[0]).sort()).toEqual(['claude', 'codex']);
      }

      // Direction B: gstack ./setup runs FIRST, then @gskills/core/hooks adds and removes gskills hooks.
      {
        const f = makeFixture();
        const gstackStateRoot = path.join(f.dir, 'gstack-state');
        const gskillsHome = path.join(f.dir, 'gskills-home');
        const gskillsStateRoot = path.join(f.dir, 'gskills-state');
        const gskillsApp = path.join(f.dir, 'gskills-app');
        const codexHome = path.join(f.home, '.codex');
        const claudeSettings = path.join(f.home, '.claude', 'settings.json');
        const codexHooks = path.join(codexHome, 'hooks.json');
        const codexConfig = path.join(codexHome, 'config.toml');

        put(path.join(gstackStateRoot, 'config.yaml'), 'telemetry: off\nartifacts_sync: off\n');
        put(path.join(f.commands, 'codex'), '#!/usr/bin/env bash\necho "codex-cli 0.171.0"\n', 0o755);
        put(path.join(gskillsApp, 'hooks', 'gskills-hook.mjs'), '#!/usr/bin/env node\nprocess.exit(0);\n', 0o755);
        put(codexConfig, 'model = "gpt-6.2-sol"\n');

        const src = makeSource(f, path.join(f.dir, 'gstack-src'));
        const env: Record<string, string> = {
          ...f.env,
          CODEX_HOME: codexHome,
          GSTACK_STATE_ROOT: gstackStateRoot,
          GSTACK_HOME: gstackStateRoot,
          GSKILLS_HOME: gskillsHome,
          GSKILLS_STATE_ROOT: gskillsStateRoot,
          GSTACK_NO_ANALYTICS: '1',
          GSTACK_SKIP_GBRAIN_DETECT: '1',
        };

        expect(runSetup(f, path.join(src, 'setup'), ['--host', 'claude'], { env }).status).toBe(0);
        expect(runSetup(f, path.join(src, 'setup'), ['--host', 'codex'], { env }).status).toBe(0);

        const claudeBeforeGskills = JSON.parse(fs.readFileSync(claudeSettings, 'utf8')) as HooksDoc;
        const codexBeforeGskills = JSON.parse(fs.readFileSync(codexHooks, 'utf8')) as HooksDoc;

        const target: GskillsCoreHookTarget = {
          home: gskillsHome,
          stateRoot: gskillsStateRoot,
          app: gskillsApp,
          bun: process.execPath,
        };
        hooksMod.editClaudeHooks(claudeSettings, target);
        hooksMod.editCodexHooks(codexHooks, codexConfig, target);

        expect(hooksMod.hooksWired(claudeSettings, 'claude-code', target)).toBe(true);
        expect(hooksMod.hooksWired(codexHooks, 'codex', target)).toBe(true);

        const claudeAfterAdd = JSON.parse(fs.readFileSync(claudeSettings, 'utf8')) as HooksDoc;
        const codexAfterAdd = JSON.parse(fs.readFileSync(codexHooks, 'utf8')) as HooksDoc;
        expect(() => hooksMod.validateCodexHooks(codexAfterAdd)).not.toThrow();
        assertCodex0170HooksSchema(codexAfterAdd);
        expect(claudeAfterAdd.hooks?.PreToolUse).toEqual(claudeBeforeGskills.hooks?.PreToolUse);
        expect(claudeAfterAdd.hooks?.Stop).toEqual(claudeBeforeGskills.hooks?.Stop);
        expect(codexAfterAdd.hooks?.PreToolUse).toEqual(codexBeforeGskills.hooks?.PreToolUse);
        expect(codexAfterAdd.hooks?.Stop).toEqual(codexBeforeGskills.hooks?.Stop);

        // Removing gskills hooks leaves gstack's PreToolUse and Stop hooks completely intact.
        hooksMod.editClaudeHooks(claudeSettings, target, true);
        hooksMod.editCodexHooks(codexHooks, codexConfig, target, true);
        expect(hooksMod.hooksWired(claudeSettings, 'claude-code', target)).toBe(false);
        expect(hooksMod.hooksWired(codexHooks, 'codex', target)).toBe(false);

        const claudeAfterRemove = JSON.parse(fs.readFileSync(claudeSettings, 'utf8')) as HooksDoc;
        const codexAfterRemove = JSON.parse(fs.readFileSync(codexHooks, 'utf8')) as HooksDoc;
        expect(() => hooksMod.validateCodexHooks(codexAfterRemove)).not.toThrow();
        expect(claudeAfterRemove.hooks?.PreToolUse).toEqual(claudeBeforeGskills.hooks?.PreToolUse);
        expect(claudeAfterRemove.hooks?.Stop).toEqual(claudeBeforeGskills.hooks?.Stop);
        expect(codexAfterRemove.hooks?.PreToolUse).toEqual(codexBeforeGskills.hooks?.PreToolUse);
        expect(codexAfterRemove.hooks?.Stop).toEqual(codexBeforeGskills.hooks?.Stop);
      }
    }, 120_000);
  },
);
