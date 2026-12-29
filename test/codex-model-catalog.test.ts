import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  SYNTHESIZED_CATALOG_CONTEXT_WINDOW,
  SYNTHESIZED_CATALOG_DISPLAY_NAME,
  SYNTHESIZED_CATALOG_TARGET_MODEL,
  codexCatalogOverrideArgs,
  configTomlHasModelCatalog,
  hasExplicitCatalogArg,
  resolveCodexCatalogOverride,
  synthesizeCodexCatalog,
} from '../lib/codex-model-catalog';
import { createRunner } from '../lib/outside-voice-runner';
import { codexHostExecArgs } from './helpers/codex-host-runner';
import { codexExecArgs } from './helpers/providers/gpt';
import { runCodexSkill } from './helpers/codex-session-runner';
import { buildLaunchSpec } from '../crew/lib/crew-local-policy';

const ROOT = path.resolve(import.meta.dir, '..');
const PROBE = path.join(ROOT, 'bin', 'gstack-codex-probe');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-model-catalog-test-'));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const GPT_62_ASTRA_ENTRY = {
  slug: 'gpt-6.2-astra',
  display_name: 'GPT-6.2-Astra',
  description: 'Our most capable model for complex coding and professional work.',
  context_window: 272000,
  tool_mode: 'code_mode_only',
  shell_type: 'unified_exec',
  apply_patch_tool_type: 'freeform',
  experimental_supported_tools: ['request_user_input_async'],
  base_instructions: 'You are Codex, an agent based on GPT-6.',
  model_messages: { instructions_template: 'You are Codex, an agent based on GPT-6.' },
  default_reasoning_level: 'medium',
  supported_reasoning_levels: [{ effort: 'low', description: 'low' }, { effort: 'high', description: 'high' }],
  visibility: 'list',
  upgrade: { model: 'gpt-6.3-astra' },
};

const GPT_62_SOL_ENTRY = {
  slug: 'gpt-6.2-sol',
  display_name: 'GPT-6.2-Sol',
  context_window: 272000,
  tool_mode: 'code_mode_only',
};

const CATALOG_MISSING_63 = { models: [GPT_62_SOL_ENTRY, GPT_62_ASTRA_ENTRY] };
const CATALOG_NATIVE_63 = {
  models: [
    GPT_62_SOL_ENTRY,
    GPT_62_ASTRA_ENTRY,
    { ...GPT_62_ASTRA_ENTRY, slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', upgrade: null },
  ],
};

let fixtureSeq = 0;

interface FakeCodexFixture {
  dir: string;
  binDir: string;
  codexBin: string;
  stateDir: string;
  codexHome: string;
  debugLog: string;
  execLog: string;
  env: NodeJS.ProcessEnv;
}

function writeFakeCodex(binPath: string, catalogJson: unknown | 'fail', logs?: { debugLog: string; execLog: string }): void {
  const payload = catalogJson === 'fail' ? null : JSON.stringify(catalogJson);
  const debugReply = payload === null
    ? '  process.exit(1);'
    : '  process.stdout.write(' + JSON.stringify(payload) + '); process.exit(0);';
  const bakedDebug = JSON.stringify(logs?.debugLog ?? '');
  const bakedExec = JSON.stringify(logs?.execLog ?? '');
  const script = [
    'import * as fs from "node:fs";',
    'const args = process.argv.slice(2);',
    'const debugLog = process.env.FAKE_DEBUG_LOG || ' + bakedDebug + ';',
    'const execLog = process.env.FAKE_EXEC_LOG || ' + bakedExec + ';',
    'if (args[0] === "sandbox") process.exit(0);',
    'if (args[0] === "--version") { console.log("codex-cli 0.172.0"); process.exit(0); }',
    'if (args.includes("mcp")) { console.log("[]"); process.exit(0); }',
    'if (args[0] === "debug" && args[1] === "models") {',
    '  if (debugLog) fs.appendFileSync(debugLog, (process.env.CODEX_HOME || "") + "\\n");',
    debugReply,
    '}',
    'let liveCatalogEntry = null;',
    'for (let i = 0; i < args.length; i++) {',
    '  if ((args[i] === "-c" || args[i] === "--config") && args[i + 1]?.startsWith("model_catalog_json=")) {',
    '    const p = args[i + 1].slice("model_catalog_json=".length);',
    '    if (fs.existsSync(p)) {',
    '      const parsed = JSON.parse(fs.readFileSync(p, "utf8"));',
    '      liveCatalogEntry = parsed.models?.find((m: any) => m.slug === "gpt-6.3-astra") ?? null;',
    '    }',
    '  }',
    '}',
    'if (execLog) fs.appendFileSync(execLog, JSON.stringify({ args, liveCatalogEntry }) + "\\n");',
    'if (args.includes("reply OK")) { console.log("OK"); process.exit(0); }',
    'const oIdx = args.indexOf("-o");',
    'const review = "No findings.\\nRecommendation: ship as-is because every check passed.\\nVERDICT: CLEAN\\n";',
    'if (oIdx >= 0 && args[oIdx + 1]) fs.writeFileSync(args[oIdx + 1], review);',
    'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: review } }));',
    'console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 10 } }));',
  ].join('\n');
  const scriptPath = `${binPath}.ts`;
  fs.writeFileSync(scriptPath, script);
  if (process.platform === 'win32') {
    fs.writeFileSync(`${binPath}.cmd`, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
  } else {
    fs.writeFileSync(binPath, `#!/usr/bin/env bash\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
  }
}

function makeFixture(catalogJson: unknown | 'fail', configToml = ''): FakeCodexFixture {
  const dir = path.join(TMP, `f-${++fixtureSeq}`);
  const binDir = path.join(dir, 'bin');
  const stateDir = path.join(dir, 'state');
  const codexHome = path.join(dir, '.codex');
  for (const d of [binDir, stateDir, codexHome]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'auth.json'), '{}');
  if (configToml) fs.writeFileSync(path.join(codexHome, 'config.toml'), configToml);
  const debugLog = path.join(dir, 'debug.log');
  const execLog = path.join(dir, 'exec.log');
  const codexBase = path.join(binDir, 'codex');
  writeFakeCodex(codexBase, catalogJson, { debugLog, execLog });
  const codexBin = process.platform === 'win32' ? `${codexBase}.cmd` : codexBase;
  const env: NodeJS.ProcessEnv = {
    PATH: `${binDir}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}`,
    HOME: dir,
    CODEX_HOME: codexHome,
    GSTACK_STATE_ROOT: stateDir,
    GSTACK_HOME: stateDir,
    FAKE_DEBUG_LOG: debugLog,
    FAKE_EXEC_LOG: execLog,
    _TEL: 'off',
  };
  return { dir, binDir, codexBin, stateDir, codexHome, debugLog, execLog, env };
}

function extractCatalogPathFromArgs(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === '-c' || args[i] === '--config') && i + 1 < args.length) {
      const val = args[i + 1]!;
      if (val.startsWith('model_catalog_json=')) return val.slice('model_catalog_json='.length);
    }
  }
  return null;
}

function assertCodeModeCatalogContract(catalogPath: string): void {
  expect(catalogPath).not.toContain('"');
  expect(fs.existsSync(catalogPath)).toBe(true);
  const parsed = JSON.parse(fs.readFileSync(catalogPath, 'utf8')) as { models: Record<string, unknown>[] };
  expect(parsed.models.some((m) => m.slug === 'gpt-6.2-sol')).toBe(true);
  expect(parsed.models.some((m) => m.slug === 'gpt-6.2-astra')).toBe(true);
  const astra63 = parsed.models.find((m) => m.slug === SYNTHESIZED_CATALOG_TARGET_MODEL);
  expect(astra63).toBeDefined();
  expect(astra63!.display_name).toBe(SYNTHESIZED_CATALOG_DISPLAY_NAME);
  expect(astra63!.context_window).toBe(SYNTHESIZED_CATALOG_CONTEXT_WINDOW);
  expect(astra63!.tool_mode).toBe('code_mode_only');
  expect(astra63!.shell_type).toBe('unified_exec');
  expect(astra63!.apply_patch_tool_type).toBe('freeform');
  expect(astra63!.experimental_supported_tools).toEqual(['request_user_input_async']);
  expect(astra63!.upgrade).toBeNull();
}

describe('synthesizeCodexCatalog (pure catalog contract)', () => {
  test('clones gpt-6.2-astra into gpt-6.3-astra with Code Mode fields and 272k context while keeping native models', () => {
    const res = synthesizeCodexCatalog(CATALOG_MISSING_63);
    expect(res.status).toBe('synthesized');
    if (res.status !== 'synthesized') throw new Error('expected synthesized');
    expect(res.catalog.models.map((m) => m.slug)).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra']);
    const entry = res.catalog.models[2]!;
    expect(entry.display_name).toBe('GPT-6.3-Astra');
    expect(entry.context_window).toBe(272_000);
    expect(entry.tool_mode).toBe('code_mode_only');
    expect(entry.apply_patch_tool_type).toBe('freeform');
    expect(entry.experimental_supported_tools).toEqual(['request_user_input_async']);
    expect(entry.upgrade).toBeNull();
  });

  test('returns native when gpt-6.3-astra is already present', () => {
    expect(synthesizeCodexCatalog(CATALOG_NATIVE_63)).toEqual({ status: 'native' });
  });

  test('fails open (unsupported) when gpt-6.2-astra is absent or payload is malformed', () => {
    expect(synthesizeCodexCatalog({ models: [GPT_62_SOL_ENTRY] })).toEqual({ status: 'unsupported' });
    expect(synthesizeCodexCatalog({})).toEqual({ status: 'unsupported' });
    expect(synthesizeCodexCatalog(null)).toEqual({ status: 'unsupported' });
  });
});

describe('resolveCodexCatalogOverride (guards, caching, binary upgrade invalidation)', () => {
  test('synthesizes override when native gpt-6.3-astra is missing, caches by binary fingerprint, and auto-skips after upgrade', () => {
    const f = makeFixture(CATALOG_MISSING_63);
    const first = resolveCodexCatalogOverride({ model: 'gpt-6.3-astra', env: f.env });
    expect(first.status).toBe('synthesized');
    if (first.status !== 'synthesized') throw new Error('expected synthesized');
    expect(first.cached).toBe(false);
    expect(first.args[0]).toBe('-c');
    expect(first.args[1]).toBe(`model_catalog_json=${first.catalogPath.replace(/\\/g, '/')}`);
    assertCodeModeCatalogContract(first.catalogPath);
    // Probe ran under an isolated empty CODEX_HOME, never the user's CODEX_HOME.
    const debugHomes = fs.readFileSync(f.debugLog, 'utf8').trim().split('\n');
    expect(debugHomes).toHaveLength(1);
    expect(debugHomes[0]).not.toBe(f.codexHome);

    // Second call reuses the fingerprint cache without re-running codex debug models.
    const second = resolveCodexCatalogOverride({ model: 'openai/gpt-6.3-astra', env: f.env });
    expect(second.status).toBe('synthesized');
    if (second.status !== 'synthesized') throw new Error('expected cached synthesized');
    expect(second.cached).toBe(true);
    expect(second.catalogPath).toBe(first.catalogPath);
    expect(fs.readFileSync(f.debugLog, 'utf8').trim().split('\n')).toHaveLength(1);

    // Upgrading the codex binary to one with native gpt-6.3-astra invalidates the cache and auto-skips.
    const upgradedPath = path.join(f.binDir, 'codex');
    writeFakeCodex(upgradedPath, CATALOG_NATIVE_63);
    const wrapper = process.platform === 'win32' ? `${upgradedPath}.cmd` : upgradedPath;
    fs.appendFileSync(wrapper, process.platform === 'win32' ? 'rem upgraded\r\n' : '# upgraded\n');
    const afterUpgrade = resolveCodexCatalogOverride({ model: 'gpt-6.3-astra', env: f.env });
    expect(afterUpgrade).toEqual({ status: 'skip', reason: 'native' });
    expect(codexCatalogOverrideArgs({ model: 'gpt-6.3-astra', env: f.env })).toEqual([]);
  });

  test('auto-skips for non-gpt-6.3-astra models without invoking codex debug models', () => {
    const f = makeFixture(CATALOG_MISSING_63);
    for (const model of ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-astra', 'gpt-5.4', undefined]) {
      expect(resolveCodexCatalogOverride({ model, env: f.env })).toEqual({ status: 'skip', reason: 'different_model' });
      expect(codexCatalogOverrideArgs({ model, env: f.env })).toEqual([]);
    }
    expect(fs.existsSync(f.debugLog)).toBe(false);
  });

  test('auto-skips when caller already passes model_catalog_json on CLI or in config.toml (honoring --ignore-user-config)', () => {
    expect(hasExplicitCatalogArg(['exec', '-c', 'model_catalog_json=/a.json'])).toBe(true);
    expect(hasExplicitCatalogArg(['exec', '--config', 'model_catalog_json = /a.json'])).toBe(true);
    expect(hasExplicitCatalogArg(['exec', '--config=model_catalog_json=/a.json'])).toBe(true);
    expect(hasExplicitCatalogArg(['exec', '--', '-c', 'model_catalog_json=/a.json'])).toBe(false);

    const fExplicit = makeFixture(CATALOG_MISSING_63);
    expect(resolveCodexCatalogOverride({ model: 'gpt-6.3-astra', args: ['exec', '-c', 'model_catalog_json=/user.json'], env: fExplicit.env }))
      .toEqual({ status: 'skip', reason: 'explicit_arg' });
    expect(fs.existsSync(fExplicit.debugLog)).toBe(false);

    const fToml = makeFixture(CATALOG_MISSING_63, 'model_catalog_json = "/user/catalog.json"\n');
    expect(configTomlHasModelCatalog(fToml.env)).toBe(true);
    expect(resolveCodexCatalogOverride({ model: 'gpt-6.3-astra', env: fToml.env }))
      .toEqual({ status: 'skip', reason: 'config_toml' });
    expect(fs.existsSync(fToml.debugLog)).toBe(false);
    // With --ignore-user-config, config.toml is ignored so the override is synthesized.
    const ignored = resolveCodexCatalogOverride({ model: 'gpt-6.3-astra', args: ['exec', '--ignore-user-config'], env: fToml.env });
    expect(ignored.status).toBe('synthesized');

    // Quoted top-level TOML keys (valid TOML syntax) must also auto-skip.
    const fQuotedDouble = makeFixture(CATALOG_MISSING_63, '"model_catalog_json" = "/user/quoted.json"\n');
    expect(configTomlHasModelCatalog(fQuotedDouble.env)).toBe(true);
    expect(resolveCodexCatalogOverride({ model: 'gpt-6.3-astra', env: fQuotedDouble.env }))
      .toEqual({ status: 'skip', reason: 'config_toml' });
    const fQuotedSingle = makeFixture(CATALOG_MISSING_63, "'model_catalog_json' = '/user/single.json'\n");
    expect(configTomlHasModelCatalog(fQuotedSingle.env)).toBe(true);
    expect(resolveCodexCatalogOverride({ model: 'gpt-6.3-astra', env: fQuotedSingle.env }))
      .toEqual({ status: 'skip', reason: 'config_toml' });

    // Commented or table-scoped entries must not disable top-level override.
    const fScoped = makeFixture(CATALOG_MISSING_63, '# model_catalog_json = "/x.json"\n[profiles.custom]\nmodel_catalog_json = "/y.json"\n');
    expect(configTomlHasModelCatalog(fScoped.env)).toBe(false);
    expect(resolveCodexCatalogOverride({ model: 'gpt-6.3-astra', env: fScoped.env }).status).toBe('synthesized');
  });

  test('wrapper codexArgsPrefix script upgrades invalidate the cache fingerprint', () => {
    const f = makeFixture(CATALOG_MISSING_63);
    const scriptPath = path.join(f.dir, 'codex-wrapper.ts');
    fs.writeFileSync(scriptPath, [
      'if (process.argv[2] === "debug" && process.argv[3] === "models") {',
      `  console.log(${JSON.stringify(JSON.stringify(CATALOG_MISSING_63))});`,
      '  process.exit(0);',
      '}',
    ].join('\n'));
    const first = resolveCodexCatalogOverride({ model: 'gpt-6.3-astra', env: f.env, codexBin: process.execPath, codexArgsPrefix: [scriptPath] });
    expect(first.status).toBe('synthesized');
    // Replace the wrapped script with one advertising native gpt-6.3-astra at the same path.
    fs.writeFileSync(scriptPath, [
      'if (process.argv[2] === "debug" && process.argv[3] === "models") {',
      `  console.log(${JSON.stringify(JSON.stringify(CATALOG_NATIVE_63))});`,
      '  process.exit(0);',
      '}',
    ].join('\n'));
    const second = resolveCodexCatalogOverride({ model: 'gpt-6.3-astra', env: f.env, codexBin: process.execPath, codexArgsPrefix: [scriptPath] });
    expect(second).toEqual({ status: 'skip', reason: 'native' });
  });

  test('fails open cleanly without creating codex-catalogs directory when codex debug models fails or binary is absent', () => {
    const fBroken = makeFixture('fail');
    const catalogDir = path.join(fBroken.stateDir, 'codex-catalogs');
    expect(codexCatalogOverrideArgs({ model: 'gpt-6.3-astra', env: fBroken.env })).toEqual([]);
    expect(fs.existsSync(catalogDir)).toBe(false);
    const emptyEnv: NodeJS.ProcessEnv = { PATH: '', HOME: fBroken.dir, GSTACK_STATE_ROOT: fBroken.stateDir };
    expect(resolveCodexCatalogOverride({ model: 'gpt-6.3-astra', env: emptyEnv })).toEqual({ status: 'unavailable', reason: 'codex_not_found' });
    expect(fs.existsSync(catalogDir)).toBe(false);
  });
});

describe('Codex launcher integration (argv + Code Mode catalog contract + native auto-skip)', () => {
  test('codexHostExecArgs injects override before prompt when missing native, and auto-skips when native', () => {
    const fMissing = makeFixture(CATALOG_MISSING_63);
    const argsMissing = codexHostExecArgs('gpt-6.3-astra', 'review this', fMissing.env);
    expect(argsMissing[argsMissing.length - 1]).toBe('review this');
    const catPath = extractCatalogPathFromArgs(argsMissing);
    expect(catPath).not.toBeNull();
    assertCodeModeCatalogContract(catPath!);

    const fNative = makeFixture(CATALOG_NATIVE_63);
    const argsNative = codexHostExecArgs('gpt-6.3-astra', 'review this', fNative.env);
    expect(extractCatalogPathFromArgs(argsNative)).toBeNull();
    expect(argsNative[argsNative.length - 1]).toBe('review this');

    // When operator env sets config.toml model_catalog_json but isolated child env does not,
    // catalogEnv (child env) governs synthesis.
    const fOperatorToml = makeFixture(CATALOG_MISSING_63, 'model_catalog_json = "/operator/catalog.json"\n');
    const argsChild = codexHostExecArgs('gpt-6.3-astra', 'review this', fOperatorToml.env, fMissing.env);
    expect(extractCatalogPathFromArgs(argsChild)).toBe(catPath);
  });

  test('GptAdapter codexExecArgs injects override when missing native and auto-skips when native or explicit', () => {
    const opts = { prompt: 'hi', workdir: TMP, timeoutMs: 10_000 };
    const fMissing = makeFixture(CATALOG_MISSING_63);
    const argsMissing = codexExecArgs(opts, 'gpt-6.3-astra', fMissing.env);
    const catPath = extractCatalogPathFromArgs(argsMissing);
    expect(catPath).not.toBeNull();
    assertCodeModeCatalogContract(catPath!);

    const argsExplicit = codexExecArgs({ ...opts, extraArgs: ['-c', 'model_catalog_json=/mine.json'] }, 'gpt-6.3-astra', fMissing.env);
    expect(argsExplicit.filter((a) => a.startsWith('model_catalog_json='))).toEqual(['model_catalog_json=/mine.json']);

    const fNative = makeFixture(CATALOG_NATIVE_63);
    expect(extractCatalogPathFromArgs(codexExecArgs(opts, 'gpt-6.3-astra', fNative.env))).toBeNull();
  });

  test('crew buildLaunchSpec injects catalog override for gpt-6.3-astra while pinning fixed reasoning effort', () => {
    const fMissing = makeFixture(CATALOG_MISSING_63);
    const specMissing = buildLaunchSpec({
      harness: 'codex',
      laneId: 'lane-a',
      worktree: fMissing.dir,
      branch: 'feat/test',
      planned: ['lib/a.ts'],
      prompt: 'do work',
      model: 'gpt-6.3-astra',
      spendCapUsd: 10,
      env: fMissing.env,
    });
    const catPath = extractCatalogPathFromArgs(specMissing.args);
    expect(catPath).not.toBeNull();
    assertCodeModeCatalogContract(catPath!);
    expect(specMissing.args).toContain('model_reasoning_effort="high"');

    // Omitting --model still injects override when CODEX_HOME/config.toml selects gpt-6.3-astra.
    const fConfigModel = makeFixture(CATALOG_MISSING_63, 'model = "gpt-6.3-astra"\n');
    const specConfigModel = buildLaunchSpec({
      harness: 'codex',
      laneId: 'lane-cfg',
      worktree: fConfigModel.dir,
      branch: 'feat/test',
      planned: ['lib/a.ts'],
      prompt: 'do work',
      spendCapUsd: 10,
      env: fConfigModel.env,
    });
    const cfgCatPath = extractCatalogPathFromArgs(specConfigModel.args);
    expect(cfgCatPath).not.toBeNull();
    assertCodeModeCatalogContract(cfgCatPath!);

    const fNative = makeFixture(CATALOG_NATIVE_63);
    const specNative = buildLaunchSpec({
      harness: 'codex',
      laneId: 'lane-b',
      worktree: fNative.dir,
      branch: 'feat/test',
      planned: ['lib/a.ts'],
      prompt: 'do work',
      model: 'gpt-6.3-astra',
      spendCapUsd: 10,
      env: fNative.env,
    });
    expect(extractCatalogPathFromArgs(specNative.args)).toBeNull();
  });

  test.skipIf(process.platform === 'win32')('bin/gstack-codex-probe run-with-timeout and probe-model inject override on missing native and auto-skip on native', () => {
    const fMissing = makeFixture(CATALOG_MISSING_63);
    const rExec = spawnSync('bash', [PROBE, 'run-with-timeout', '20', 'codex', 'exec', '-', '-s', 'read-only', '-c', 'model="gpt-6.3-astra"'], {
      env: fMissing.env, input: 'review diff', encoding: 'utf8', timeout: 20_000,
    });
    expect(rExec.status).toBe(0);
    type LoggedCall = { args: string[]; liveCatalogEntry: Record<string, unknown> | null };
    const readCalls = (log: string) => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as LoggedCall);

    const execCalls = readCalls(fMissing.execLog);
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0]!.args[0]).toBe('exec');
    const catPath = extractCatalogPathFromArgs(execCalls[0]!.args);
    expect(catPath).not.toBeNull();
    assertCodeModeCatalogContract(catPath!);

    // Probe round trip also injects model_catalog_json for gpt-6.3-astra.
    const rProbe = spawnSync('bash', [PROBE, 'probe-model', 'exec', '--model', 'gpt-6.3-astra'], {
      env: fMissing.env, encoding: 'utf8', timeout: 20_000,
    });
    expect(rProbe.status).toBe(0);
    const probeCalls = readCalls(fMissing.execLog);
    expect(probeCalls).toHaveLength(2);
    expect(extractCatalogPathFromArgs(probeCalls[1]!.args)).toBe(catPath);

    // Explicit -c model_catalog_json=... skips synthesis.
    const rExplicit = spawnSync('bash', [PROBE, 'run-with-timeout', '20', 'codex', 'exec', '-c', 'model=gpt-6.3-astra', '-c', 'model_catalog_json=/custom.json'], {
      env: fMissing.env, input: 'hi', encoding: 'utf8', timeout: 20_000,
    });
    expect(rExplicit.status).toBe(0);
    const explicitCalls = readCalls(fMissing.execLog);
    expect(explicitCalls[2]!.args.filter((a) => a.startsWith('model_catalog_json='))).toEqual(['model_catalog_json=/custom.json']);

    // Native gpt-6.3-astra binary auto-skips cleanly.
    const fNative = makeFixture(CATALOG_NATIVE_63);
    const rNative = spawnSync('bash', [PROBE, 'run-with-timeout', '20', 'codex', 'exec', '-', '-c', 'model="gpt-6.3-astra"'], {
      env: fNative.env, input: 'review diff', encoding: 'utf8', timeout: 20_000,
    });
    expect(rNative.status).toBe(0);
    const nativeCalls = readCalls(fNative.execLog);
    expect(extractCatalogPathFromArgs(nativeCalls[0]!.args)).toBeNull();
  });

  test.skipIf(process.platform === 'win32')('CodexCliRunner.run injects unquoted model_catalog_json when missing native and omits when native', async () => {
    const runWithFixture = async (f: FakeCodexFixture) => {
      const promptFile = path.join(f.dir, 'prompt.md');
      const outFile = path.join(f.dir, 'out.md');
      fs.writeFileSync(promptFile, 'Review this diff.\n');
      const runner = createRunner('codex-cli');
      const res = await runner.run({
        promptFile, outFile, model: 'gpt-6.3-astra', timeoutMs: 20_000, cwd: f.dir, gate: 'review', env: f.env,
      });
      expect(res.status).toBe('completed');
      const calls = fs.readFileSync(f.execLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { args: string[]; liveCatalogEntry: Record<string, unknown> | null });
      return calls[0]!.args;
    };

    const missingArgs = await runWithFixture(makeFixture(CATALOG_MISSING_63));
    const catPath = extractCatalogPathFromArgs(missingArgs);
    expect(catPath).not.toBeNull();
    assertCodeModeCatalogContract(catPath!);
    expect(missingArgs.some((a) => a.includes('"'))).toBe(false);

    const nativeArgs = await runWithFixture(makeFixture(CATALOG_NATIVE_63));
    expect(extractCatalogPathFromArgs(nativeArgs)).toBeNull();
  });

  test.skipIf(process.platform === 'win32')('runCodexSkill injects model_catalog_json when missing native and omits when native', async () => {
    const runSkillWithFixture = async (f: FakeCodexFixture) => {
      const skillDir = path.join(f.dir, 'skill');
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: test-skill\ndescription: test\n---\nRun test.\n');
      const savedPath = process.env.PATH;
      const savedExecLog = process.env.FAKE_EXEC_LOG;
      const savedDebugLog = process.env.FAKE_DEBUG_LOG;
      const savedCodexHome = process.env.CODEX_HOME;
      const savedStateRoot = process.env.GSTACK_STATE_ROOT;
      process.env.PATH = f.env.PATH;
      process.env.FAKE_EXEC_LOG = f.execLog;
      process.env.FAKE_DEBUG_LOG = f.debugLog;
      process.env.CODEX_HOME = f.codexHome;
      process.env.GSTACK_STATE_ROOT = f.stateDir;
      try {
        await runCodexSkill({ skillDir, prompt: 'run', model: 'gpt-6.3-astra', timeoutMs: 15_000 });
      } finally {
        process.env.PATH = savedPath;
        if (savedExecLog === undefined) delete process.env.FAKE_EXEC_LOG; else process.env.FAKE_EXEC_LOG = savedExecLog;
        if (savedDebugLog === undefined) delete process.env.FAKE_DEBUG_LOG; else process.env.FAKE_DEBUG_LOG = savedDebugLog;
        if (savedCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = savedCodexHome;
        if (savedStateRoot === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = savedStateRoot;
      }
      const calls = fs.readFileSync(f.execLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { args: string[]; liveCatalogEntry: Record<string, unknown> | null });
      return calls[0]!;
    };

    const fMissing = makeFixture(CATALOG_MISSING_63);
    const missingCall = await runSkillWithFixture(fMissing);
    const catPath = extractCatalogPathFromArgs(missingCall.args);
    expect(catPath).not.toBeNull();
    expect(catPath!).toContain('codex-catalogs');
    expect(catPath!).not.toContain('"');
    expect(missingCall.liveCatalogEntry).toMatchObject({
      slug: 'gpt-6.3-astra',
      display_name: 'GPT-6.3-Astra',
      context_window: 272_000,
      tool_mode: 'code_mode_only',
      apply_patch_tool_type: 'freeform',
      experimental_supported_tools: ['request_user_input_async'],
    });

    const fNative = makeFixture(CATALOG_NATIVE_63);
    const nativeCall = await runSkillWithFixture(fNative);
    expect(extractCatalogPathFromArgs(nativeCall.args)).toBeNull();
    expect(nativeCall.liveCatalogEntry).toBeNull();
  });
});
