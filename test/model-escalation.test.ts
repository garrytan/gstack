import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ESCALATION_CATALOG, ESCALATION_PROVIDERS, type EscalationProvider } from '../lib/model-catalog';
import { AgentModelError, parseAgentModel, resolveAgentModel } from '../lib/agent-model';
import { FRONTIER_MODELS, MODEL_FAMILIES, newestModel } from '../lib/model-families';
import {
  classifyEscalation,
  classifyModel,
  detectAvailableProviders,
  ESCALATION_CAP_MAX_USD,
  ESCALATION_CAP_MIN_USD,
  MAX_ESCALATION_HOPS,
  parseEscalationJson,
  selectEscalationModels,
  type EscalationDecision,
  type EscalationTag,
} from '../lib/model-escalation';
import { modelsMain } from '../lib/model-policy-cli';
import { readModelPolicyConfig, resolveAutoEscalate, validatePolicyValue } from '../lib/model-policy';

const ROOT = path.resolve(import.meta.dir, '..');
const MODELS_BIN = path.join(ROOT, 'bin', 'gstack-models');
const CONFIG_BIN = path.join(ROOT, 'bin', 'gstack-config');
const roots: string[] = [];

afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(configYaml?: string, extraEnv: Record<string, string> = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-escalation-')));
  roots.push(root);
  const state = path.join(root, 'state');
  const home = path.join(root, 'home');
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  if (configYaml !== undefined) fs.writeFileSync(path.join(state, 'config.yaml'), configYaml);
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    GSTACK_STATE_ROOT: state,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
    ...extraEnv,
  };
  return { root, state, home, env };
}

function enabledFixture(extraEnv: Record<string, string> = {}) {
  return fixture('auto_escalate: on\n', extraEnv);
}

function runModelsCli(args: string[], env: Record<string, string>, cwd = ROOT) {
  const result = spawnSync(process.execPath, [MODELS_BIN, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function runConfigCli(args: string[], env: Record<string, string>) {
  const result = spawnSync('bash', [CONFIG_BIN, ...args], {
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function classifyCli(args: string[], env: Record<string, string>, cwd = ROOT): { code: number | null; out: EscalationDecision; stderr: string } {
  const res = runModelsCli(['classify', ...args], env, cwd);
  expect(res.stderr, res.stderr).toBe('');
  return { code: res.code, out: JSON.parse(res.stdout) as EscalationDecision, stderr: res.stderr };
}

describe('Google families and escalation catalog', () => {
  test('lib/model-families.ts registers neon and carbon alongside Anthropic and OpenAI', () => {
    expect(newestModel('neon')).toBe('gemini-4-neon');
    expect(newestModel('carbon')).toBe('gemini-4-carbon');
    expect(newestModel('opus')).toBe('claude-opus-5-6');
    expect(newestModel('fable')).toBe('claude-fable-5-2');
    expect(newestModel('astra')).toBe('gpt-6.3-astra');
    expect(newestModel('sol')).toBe('gpt-6.2-sol');
    expect(FRONTIER_MODELS).toEqual(['claude-opus-5-6', 'gemini-4-neon']);
    expect(MODEL_FAMILIES.find(f => f.family === 'neon')).toEqual({ family: 'neon', provider: 'google', model: 'gemini-4-neon' });
    expect(MODEL_FAMILIES.find(f => f.family === 'carbon')).toEqual({ family: 'carbon', provider: 'google', model: 'gemini-4-carbon', readOnlyAuditOnly: true });
    expect(MODEL_FAMILIES.find(f => f.family === 'particle')).toEqual({ family: 'particle', provider: 'particle', model: 'particle-1' });
    expect(newestModel('particle')).toBe('particle-1');
    expect(parseAgentModel('neon')).toEqual({ kind: 'model', provider: 'google', model: 'gemini-4-neon', family: 'neon' });
    expect(parseAgentModel('carbon')).toBeNull();
  });

  test('ESCALATION_CATALOG marks gemini-4-carbon strictly readOnlyAuditOnly', () => {
    const carbon = ESCALATION_CATALOG.find(e => e.family === 'carbon');
    const neon = ESCALATION_CATALOG.find(e => e.family === 'neon');
    expect(carbon).toMatchObject({ provider: 'google', modelId: 'gemini-4-carbon', readOnlyAuditOnly: true });
    expect(neon).toMatchObject({ provider: 'google', modelId: 'gemini-4-neon', readOnlyAuditOnly: false });
  });
});

describe('Tier 1 preflight triggers', () => {
  test.each([
    ['auth/security path', ['src/auth/jwt.ts'], 'risk_surface:auth_security', 'escalated:mission-critical'],
    ['camelCase auth middleware', ['src/authMiddleware.ts'], 'risk_surface:auth_security', 'escalated:mission-critical'],
    ['security redact binary', ['bin/gstack-redact'], 'risk_surface:auth_security', 'escalated:mission-critical'],
    ['storage migration SQL', ['db/migrations/0042_users.sql'], 'risk_surface:storage_sync_merge_gate', 'escalated:mission-critical'],
    ['WAL Rust module', ['crates/store/src/wal.rs'], 'risk_surface:storage_sync_merge_gate', 'escalated:mission-critical'],
    ['OCC lock module', ['lib/occ/retry.ts'], 'risk_surface:storage_sync_merge_gate', 'escalated:mission-critical'],
    ['data sync engine', ['src/sync/engine.ts'], 'risk_surface:storage_sync_merge_gate', 'escalated:mission-critical'],
    ['merge gate / ship queue', ['crew/lib/ship-queue-land.ts'], 'risk_surface:storage_sync_merge_gate', 'escalated:mission-critical'],
    ['pregate policy', ['lib/pregate/policy.ts'], 'risk_surface:storage_sync_merge_gate', 'escalated:mission-critical'],
    ['money / billing Stripe', ['src/billing/stripe.ts'], 'risk_surface:money_billing', 'escalated:mission-critical'],
    ['payments refund service', ['services/payments/refund.go'], 'risk_surface:money_billing', 'escalated:mission-critical'],
    ['prod deploy workflow', ['.github/workflows/deploy-prod.yml'], 'risk_surface:prod_p0_red_main', 'escalated:mission-critical'],
    ['prod deploy yaml directly under deploy/', ['deploy/prod.yaml'], 'risk_surface:prod_p0_red_main', 'escalated:mission-critical'],
    ['github workflow release gate', ['.github/workflows/release-gate.yml'], 'risk_surface:prod_p0_red_main', 'escalated:mission-critical'],
    ['prod terraform infra', ['infra/prod/vpc.tf'], 'risk_surface:prod_p0_red_main', 'escalated:mission-critical'],
  ] as const)('%s triggers tier1_preflight', (_label, paths, expectedTrigger, expectedTag: EscalationTag) => {
    const { env } = enabledFixture();
    const res = classifyEscalation({ paths, providers: ['anthropic', 'openai', 'google'] }, { env });
    expect(res.escalate).toBe(true);
    expect(res.tier).toBe('tier1_preflight');
    expect(res.trigger).toBe(expectedTrigger);
    expect(res.tag).toBe(expectedTag);
    expect(res.cap_usd).toBeNull();
    expect(res.audit_budget_usd).toBeNull();
    expect(res.max_hops).toBe(MAX_ESCALATION_HOPS);
    expect(res.max_hops).toBeNull();
  });

  test('>10-file cross-system refactor triggers escalated:hard, while <=10 files does not', () => {
    const { env } = enabledFixture();
    const tenFiles = [
      ...Array.from({ length: 5 }, (_, i) => `src/api/route-${i}.ts`),
      ...Array.from({ length: 5 }, (_, i) => `src/worker/job-${i}.ts`),
    ];
    expect(classifyEscalation({ paths: tenFiles }, { env }).escalate).toBe(false);

    const elevenFiles = [...tenFiles, 'src/worker/job-5.ts'];
    const escalated = classifyEscalation({ paths: elevenFiles, providers: ['anthropic', 'openai', 'google'] }, { env });
    expect(escalated.escalate).toBe(true);
    expect(escalated.tier).toBe('tier1_preflight');
    expect(escalated.trigger).toBe('cross_system_refactor');
    expect(escalated.tag).toBe('escalated:hard');
    expect(escalated.cap_usd).toBeNull();
  });

  test('explicit tags (hard, p0, mission-critical) and prod/red-main flags escalate', () => {
    const { env } = enabledFixture();
    const hard = classifyEscalation({ tags: ['hard'] }, { env });
    expect(hard).toMatchObject({ escalate: true, tier: 'tier1_preflight', trigger: 'explicit_tag:hard', tag: 'escalated:hard' });

    const p0 = classifyEscalation({ tags: ['p0'] }, { env });
    expect(p0).toMatchObject({ escalate: true, tier: 'tier1_preflight', trigger: 'explicit_tag:p0', tag: 'escalated:mission-critical' });

    const mc = classifyEscalation({ tags: ['mission-critical'] }, { env });
    expect(mc).toMatchObject({ escalate: true, tier: 'tier1_preflight', trigger: 'explicit_tag:mission-critical', tag: 'escalated:mission-critical' });

    const redMain = classifyEscalation({ redMain: true }, { env });
    expect(redMain).toMatchObject({ escalate: true, tier: 'tier1_preflight', trigger: 'risk_surface:prod_p0_red_main', tag: 'escalated:mission-critical' });
  });
});

describe('Tier 2 mid-flight triggers', () => {
  test('consecutive CI/test fix failures >=2 escalate, 1 does not', () => {
    const { env } = enabledFixture();
    expect(classifyEscalation({ ciFailures: 1 }, { env }).escalate).toBe(false);
    const out = classifyEscalation({ ciFailures: 2 }, { env });
    expect(out).toMatchObject({ escalate: true, tier: 'tier2_midflight', trigger: 'ci_test_failures', tag: 'escalated:broken' });
  });

  test('/review bounces >=2 escalate, 1 does not', () => {
    const { env } = enabledFixture();
    expect(classifyEscalation({ reviewBounces: 1 }, { env }).escalate).toBe(false);
    const out = classifyEscalation({ reviewBounces: 2 }, { env });
    expect(out).toMatchObject({ escalate: true, tier: 'tier2_midflight', trigger: 'review_bounces', tag: 'escalated:broken' });
  });

  test('gstack-first-use failures >=2 escalate, 1 does not', () => {
    const { env } = enabledFixture();
    expect(classifyEscalation({ firstUseFailures: 1 }, { env }).escalate).toBe(false);
    const out = classifyEscalation({ firstUseFailures: 2 }, { env });
    expect(out).toMatchObject({ escalate: true, tier: 'tier2_midflight', trigger: 'first_use_failures', tag: 'escalated:broken' });
  });

  test('token count and elapsed hours alone do not trigger heuristic escalation (no 150M/2h stall ceilings)', () => {
    const { env } = enabledFixture();
    expect(classifyEscalation({ ownTokens: 150_000_000, greenRepro: false }, { env })).toMatchObject({ escalate: false, reason: 'no_escalation_trigger' });
    expect(classifyEscalation({ ownTokens: 500_000_000, greenRepro: false }, { env })).toMatchObject({ escalate: false, reason: 'no_escalation_trigger' });
    expect(classifyEscalation({ workingHours: 2.1, greenRepro: false }, { env })).toMatchObject({ escalate: false, reason: 'no_escalation_trigger' });
    expect(classifyEscalation({ workingHours: 10, greenRepro: false }, { env })).toMatchObject({ escalate: false, reason: 'no_escalation_trigger' });
  });
});

describe('provider-aware fallback and Carbon-never-in-build invariant', () => {
  test('all 4 primary provider fallback modes produce exact expected model assignments', () => {
    const { env } = enabledFixture();

    const multi = classifyEscalation({ paths: ['src/auth/session.ts'], providers: ['anthropic', 'openai', 'google'] }, { env });
    expect(multi).toMatchObject({
      escalate: true,
      provider_mode: 'multi_provider',
      audit_models: ['claude-fable-5-2', 'gpt-6.3-astra', 'gemini-4-carbon'],
      build_model: 'claude-fable-5-2',
      parallel_slice_model: 'gemini-4-neon',
      parallel_slice_reasoning: 'xhigh',
      review_model: 'gpt-6.3-astra',
      audit_budget_usd: null,
      cap_usd: null,
    });

    const claudeCodex = classifyEscalation({ paths: ['src/auth/session.ts'], providers: ['anthropic', 'openai'] }, { env });
    expect(claudeCodex).toMatchObject({
      escalate: true,
      provider_mode: 'claude_codex',
      audit_models: ['claude-fable-5-2', 'gpt-6.3-astra'],
      build_model: 'claude-fable-5-2',
      parallel_slice_model: null,
      review_model: 'gpt-6.3-astra',
    });

    const claudeOnly = classifyEscalation({ tags: ['hard'], providers: ['anthropic'] }, { env });
    expect(claudeOnly).toMatchObject({
      escalate: true,
      provider_mode: 'claude_only',
      audit_models: ['claude-fable-5-2'],
      build_model: 'claude-fable-5-2',
      parallel_slice_model: null,
      review_model: 'claude-fable-5-2',
      cap_usd: null,
    });

    const codexOnly = classifyEscalation({ tags: ['hard'], providers: ['openai'] }, { env });
    expect(codexOnly).toMatchObject({
      escalate: true,
      provider_mode: 'codex_only',
      audit_models: ['gpt-6.3-astra'],
      build_model: 'gpt-6.3-astra',
      parallel_slice_model: null,
      review_model: 'gpt-6.3-astra',
    });
  });

  test('environment detection recognizes Capy multi-provider and single-provider setups', () => {
    const capy = enabledFixture({ GSTACK_CAPY: '1' });
    expect(classifyEscalation({ tags: ['hard'] }, { env: capy.env }).provider_mode).toBe('multi_provider');

    const anthropicOnly = enabledFixture({ ANTHROPIC_API_KEY: 'placeholder' });
    expect(classifyEscalation({ tags: ['hard'] }, { env: anthropicOnly.env }).provider_mode).toBe('claude_only');

    const openaiOnly = enabledFixture({ OPENAI_API_KEY: 'placeholder' });
    expect(classifyEscalation({ tags: ['hard'] }, { env: openaiOnly.env }).provider_mode).toBe('codex_only');

    expect(detectAvailableProviders({ CLAUDECODE: '1', OPENAI_API_KEY: 'placeholder' })).toEqual(['anthropic', 'openai']);
    expect(detectAvailableProviders({ CLAUDECODE: '1', GEMINI_API_KEY: 'placeholder' })).toEqual(['anthropic', 'google']);
    expect(detectAvailableProviders({ CLAUDE_CODE_ENTRYPOINT: 'cli', GEMINI_API_KEY: 'placeholder' })).toEqual(['anthropic', 'google']);
    expect(detectAvailableProviders({ GSTACK_ACTIVE_HOST: 'claude', GEMINI_API_KEY: 'placeholder' })).toEqual(['anthropic', 'google']);
    expect(detectAvailableProviders({ CODEX_THREAD_ID: 't1', GEMINI_API_KEY: 'placeholder' })).toEqual(['openai', 'google']);
    expect(detectAvailableProviders({ CLAUDECODE: '1', CODEX_API_KEY: 'placeholder' })).toEqual(['anthropic', 'openai']);
    expect(detectAvailableProviders({ CLAUDE_CODE_USE_BEDROCK: '1' })).toEqual([]);
    const bedrockOnly = enabledFixture({ CLAUDE_CODE_USE_BEDROCK: '1' });
    expect(classifyEscalation({ tags: ['p0'] }, { env: bedrockOnly.env })).toMatchObject({ escalate: false, reason: 'custom_provider_endpoint' });
    const claudeSubWithGemini = enabledFixture({ CLAUDECODE: '1', GEMINI_API_KEY: 'placeholder' });
    expect(classifyEscalation({ tags: ['p0'] }, { env: claudeSubWithGemini.env })).toMatchObject({
      provider_mode: 'anthropic_google',
      build_model: 'claude-fable-5-2',
      review_model: 'gemini-4-carbon',
    });
  });

  test('gemini-4-carbon NEVER enters build_model or parallel_slice_model for any provider subset', () => {
    const subsets: EscalationProvider[][] = [];
    for (let mask = 1; mask < (1 << ESCALATION_PROVIDERS.length); mask++) {
      subsets.push(ESCALATION_PROVIDERS.filter((_, idx) => Boolean(mask & (1 << idx))));
    }
    expect(subsets).toHaveLength(7);
    const carbon = newestModel('carbon');
    for (const providers of subsets) {
      const plan = selectEscalationModels(providers);
      expect(plan.build_model, providers.join(',')).not.toBe(carbon);
      expect(plan.parallel_slice_model, providers.join(',')).not.toBe(carbon);
      if (providers.includes('google')) {
        expect(plan.audit_models, providers.join(',')).toContain(carbon);
      }
    }
  });
});

describe('guardrails: max_hops, cap_usd, auto_escalate, and eval-subject immunity', () => {
  test('no default 2-hop ceiling: escalation continues cleanly across hops >= 2 with max_hops null', () => {
    const { env } = enabledFixture();
    for (const hops of [0, 1, 2, 3, 5]) {
      const out = classifyEscalation({ tags: ['p0'], paths: ['src/auth/jwt.ts'], ciFailures: 4, hops, providers: ['anthropic', 'openai', 'google'] }, { env });
      expect(out).toMatchObject({
        tier: 'tier2_midflight',
        escalate: true,
        cap_usd: null,
        audit_budget_usd: null,
        max_hops: null,
        hops,
        next_hops: hops + 1,
        tag: 'escalated:mission-critical',
      });
    }
  });

  test('cap_usd defaults to null and honors any explicit non-negative caller-supplied --cap-usd without $25-$100 clamping', () => {
    const { env } = enabledFixture();
    expect(ESCALATION_CAP_MIN_USD).toBe(0);
    expect(ESCALATION_CAP_MAX_USD).toBe(Number.POSITIVE_INFINITY);
    expect(classifyCli(['--tag', 'hard'], env).out.cap_usd).toBeNull();
    expect(classifyCli(['--tag', 'hard', '--cap-usd', '0'], env).out.cap_usd).toBe(0);
    expect(classifyCli(['--tag', 'hard', '--cap-usd', '10'], env).out.cap_usd).toBe(10);
    expect(classifyCli(['--tag', 'hard', '--cap-usd', '60'], env).out.cap_usd).toBe(60);
    expect(classifyCli(['--tag', 'hard', '--cap-usd', '250'], env).out.cap_usd).toBe(250);
    expect(runModelsCli(['classify', '--tag', 'hard', '--cap-usd', '-5'], env).code).toBe(2);
    expect(runModelsCli(['classify', '--tag', 'hard', '--cap-usd', 'abc'], env).code).toBe(2);
  });

  test('auto_escalate defaults to off and honors config on/off and GSTACK_AUTO_ESCALATE=on/off', () => {
    const clean = fixture();
    expect(readModelPolicyConfig({ env: clean.env }).autoEscalate.value).toBe('off');
    expect(resolveAutoEscalate({ env: clean.env })).toMatchObject({ value: 'off', source: 'default' });
    const outDefault = classifyEscalation({ tags: ['p0'], paths: ['src/auth/jwt.ts'] }, { env: clean.env });
    expect(outDefault).toMatchObject({ escalate: false, tier: 'none', tag: null, reason: 'auto_escalate_disabled' });

    const cfgOn = fixture('auto_escalate: on\n');
    expect(resolveAutoEscalate({ env: cfgOn.env })).toMatchObject({ value: 'on', source: 'config' });
    const outCfgOn = classifyEscalation({ tags: ['p0'], paths: ['src/auth/jwt.ts'], providers: ['anthropic', 'openai', 'google'] }, { env: cfgOn.env });
    expect(outCfgOn).toMatchObject({ escalate: true, tier: 'tier1_preflight', tag: 'escalated:mission-critical' });

    const envOn = fixture('auto_escalate: off\n', { GSTACK_AUTO_ESCALATE: 'on' });
    expect(resolveAutoEscalate({ env: envOn.env })).toMatchObject({ value: 'on', source: 'env' });
    const outEnvOn = classifyEscalation({ tags: ['p0'], paths: ['src/auth/jwt.ts'], providers: ['anthropic', 'openai', 'google'] }, { env: envOn.env });
    expect(outEnvOn).toMatchObject({ escalate: true, tier: 'tier1_preflight', tag: 'escalated:mission-critical' });

    const envOff = fixture('auto_escalate: on\n', { GSTACK_AUTO_ESCALATE: 'off' });
    const outEnv = classifyEscalation({ tags: ['p0'], paths: ['src/auth/jwt.ts'] }, { env: envOff.env });
    expect(outEnv).toMatchObject({ escalate: false, tier: 'none', tag: null, reason: 'auto_escalate_disabled' });

    expect(validatePolicyValue('auto_escalate', 'on')).toBeNull();
    expect(validatePolicyValue('auto_escalate', 'off')).toBeNull();
    expect(validatePolicyValue('auto_escalate', 'maybe')?.reason).toBe('invalid_auto_escalate');

    const badEnv = fixture(undefined, { GSTACK_AUTO_ESCALATE: 'maybe' }).env;
    const badClassify = modelsMain(['classify', '--tag', 'p0', '--json'], badEnv);
    expect(badClassify.code).toBe(1);
    const badClassifyDoc = JSON.parse(badClassify.stdout);
    expect(badClassifyDoc.ok).toBe(false);
    expect(badClassifyDoc.decision).toBeUndefined();
    expect(badClassifyDoc.errors[0]).toMatchObject({ reason: 'invalid_auto_escalate', key: 'GSTACK_AUTO_ESCALATE' });
    expect(badClassifyDoc.errors[0].repair).toEqual(['unset GSTACK_AUTO_ESCALATE', 'export GSTACK_AUTO_ESCALATE=off']);

    const badResolve = modelsMain(['resolve', '--role', 'escalation', '--json'], badEnv);
    expect(badResolve.code).toBe(1);
    expect(JSON.parse(badResolve.stdout).errors[0]).toMatchObject({ reason: 'invalid_auto_escalate', key: 'GSTACK_AUTO_ESCALATE' });
  });

  test('detectAvailableProviders checks ~/.codex/auth.json for Codex CLI login', () => {
    const { root, env } = enabledFixture({ CLAUDECODE: '1' });
    expect(detectAvailableProviders(env)).toEqual(['anthropic']);
    const codexDir = path.join(root, 'home', '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(path.join(codexDir, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt' }) + '\n');
    expect(detectAvailableProviders(env)).toEqual(['anthropic', 'openai']);
    const decision = classifyEscalation({ paths: ['lib/auth/session.ts'] }, { env });
    expect(decision).toMatchObject({
      escalate: true,
      provider_mode: 'claude_codex',
      review_model_id: 'openai/gpt-6.3-astra',
      review_cross_family: true,
    });
  });

  test('strict eval-subject immunity ALWAYS returns escalate: false with reason eval_subject_immune', () => {
    const severeArgs = ['--paths', 'src/auth/jwt.ts,src/billing/stripe.ts', '--p0', '--red-main', '--ci-failures', '5', '--tokens-m', '300'];

    const byFlag = classifyCli([...severeArgs, '--eval-subject'], enabledFixture().env);
    expect(byFlag.code).toBe(0);
    expect(byFlag.out).toMatchObject({ escalate: false, tier: 'none', trigger: null, audit_models: [], build_model: null, review_model: null, tag: null, reason: 'eval_subject_immune' });

    const byEnv = classifyCli(severeArgs, enabledFixture({ GSTACK_EVAL_SUBJECT: '1' }).env);
    expect(byEnv.code).toBe(0);
    expect(byEnv.out).toMatchObject({ escalate: false, reason: 'eval_subject_immune' });

    const byRunId = classifyCli(severeArgs, enabledFixture({ EVALS_RUN_ID: 'eval-run-42' }).env);
    expect(byRunId.code).toBe(0);
    expect(byRunId.out).toMatchObject({ escalate: false, reason: 'eval_subject_immune' });

    const byEvalDir = classifyCli(severeArgs, enabledFixture({ GSTACK_EVAL_DIR: '/tmp/eval-out' }).env);
    expect(byEvalDir.code).toBe(0);
    expect(byEvalDir.out).toMatchObject({ escalate: false, reason: 'eval_subject_immune' });
  });
});

describe('zero false escalation on routine low-risk and docs diffs', () => {
  test.each([
    ['docs mentioning auth/billing', ['README.md', 'docs/auth.md', 'docs/billing.md', 'docs/model-policy.md', 'CHANGELOG.md', 'changelog.d/fix-typo.md']],
    ['test-only changes', ['test/auth.test.ts', 'test/billing.spec.ts', 'test/fixtures/migrations.sql']],
    ['tricky substring false-positive controls', ['src/author.ts', 'src/walker.ts', 'src/occur.ts', 'src/products/item.ts', 'lib/spawn-sync.ts', 'lib/spawnSync.ts', 'lib/claude-code-migration.ts', 'lib/worktree-checkout.ts', '.gstack/tmp/scratch.json', 'styles/design-tokens.css', 'src/ui/recharge.ts']],
    ['routine UI and lint workflow', ['src/components/Button.tsx', 'src/utils/format.ts', '.github/workflows/lint.yml']],
    ['12 files inside one single subsystem', Array.from({ length: 12 }, (_, i) => `src/components/Card${i}.tsx`)],
    ['15 documentation files across directories', Array.from({ length: 15 }, (_, i) => `docs/guides/page-${i}.md`)],
  ])('%s does not escalate', (_label, paths) => {
    const { env } = enabledFixture();
    const out = classifyEscalation({ paths, providers: ['anthropic', 'openai', 'google'] }, { env });
    expect(out).toMatchObject({
      tier: 'none',
      trigger: null,
      escalate: false,
      audit_models: [],
      build_model: null,
      review_model: null,
      cap_usd: null,
      audit_budget_usd: null,
      max_hops: null,
      tag: null,
      reason: 'no_escalation_trigger',
    });
  });
});

describe('CLI integration: deterministic JSON schema, --input, --git-diff, resolve --role escalation, gstack-config', () => {
  test('classify stdout contains the exact deterministic schema keys and writes nothing', () => {
    const { root, state, env } = enabledFixture();
    const before = fs.readdirSync(state).sort();
    const { code, out } = classifyCli(['--paths', 'src/auth/jwt.ts', '--providers', 'anthropic,openai,google'], env, root);
    expect(code).toBe(0);
    for (const key of ['tier', 'trigger', 'escalate', 'audit_models', 'build_model', 'review_model', 'cap_usd', 'max_hops', 'tag', 'reason'] as const) {
      expect(Object.hasOwn(out, key), `missing schema key ${key}`).toBe(true);
    }
    expect(fs.readdirSync(state).sort()).toEqual(before);
  });

  test('--input parses snake_case JSON and merges CLI flag overrides', () => {
    const { root, env } = enabledFixture();
    const inputPath = path.join(root, 'case.json');
    fs.writeFileSync(inputPath, JSON.stringify({
      changed_paths: ['src/billing/invoice.ts'],
      ci_failures: 2,
      hops: 1,
      providers: ['anthropic', 'openai'],
    }));
    const { code, out } = classifyCli(['--input', inputPath, '--providers', 'anthropic,openai,google'], env, root);
    expect(code).toBe(0);
    expect(out).toMatchObject({
      tier: 'tier2_midflight',
      escalate: true,
      tag: 'escalated:mission-critical',
      provider_mode: 'multi_provider',
      hops: 1,
    });
    expect(out.triggers).toContain('ci_test_failures');
    expect(out.triggers).toContain('risk_surface:money_billing');
  });

  test('--git-diff --base reads committed and uncommitted paths from a standalone git repo', () => {
    const { root, env } = enabledFixture();
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const git = (args: string[]) => {
      const r = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8', timeout: 30_000 });
      expect(r.status, r.stderr).toBe(0);
    };
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
    git(['add', 'README.md']);
    git(['commit', '-m', 'seed']);

    git(['checkout', '-b', 'feature/auth-fix']);
    fs.mkdirSync(path.join(repo, 'src', 'auth'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'auth', 'oauth.ts'), 'export const ok = true;\n');
    git(['add', 'src/auth/oauth.ts']);
    git(['commit', '-m', 'touch oauth']);

    const { code, out } = classifyCli(['--git-diff', '--base', 'main', '--providers', 'anthropic,openai,google'], env, repo);
    expect(code).toBe(0);
    expect(out).toMatchObject({
      tier: 'tier1_preflight',
      trigger: 'risk_surface:auth_security',
      escalate: true,
      tag: 'escalated:mission-critical',
    });
  });

  test('resolve --role escalation works in JSON and human output', () => {
    const { env } = fixture();
    const res = modelsMain(['resolve', '--role', 'escalation', '--providers', 'anthropic,openai,google', '--json'], env);
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.escalation).toMatchObject({
      role: 'escalation',
      auto_escalate: 'off',
      auto_escalate_source: 'default',
      provider_mode: 'multi_provider',
      audit_models: ['claude-fable-5-2', 'gpt-6.3-astra', 'gemini-4-carbon'],
      build_model: 'claude-fable-5-2',
      parallel_slice_model: 'gemini-4-neon',
      review_model: 'gpt-6.3-astra',
      audit_budget_usd: null,
      cap_usd_range: null,
      max_hops: null,
    });
    const human = modelsMain(['resolve', '--role', 'escalation', '--providers', 'anthropic,openai,google'], env);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain('no default dollar ceiling');
    expect(human.stdout).toContain('no default cap or hop ceiling');
    expect(human.stdout).not.toContain('$null');
    expect(human.stdout).not.toContain('Infinity');
    expect(human.stdout).not.toContain('max_hops=null');
  });

  test('parseEscalationJson accepts cap_usd: null as uncapped and classifyEscalation rejects negative/non-finite capUsd', () => {
    const { root, env } = enabledFixture();
    expect(parseEscalationJson('{"tags":["hard"],"cap_usd":null}').capUsd).toBeUndefined();
    expect(parseEscalationJson('{"tags":["hard"],"capUsd":null,"cap_usd":50}').capUsd).toBeUndefined();
    const inputPath = path.join(root, 'null-cap.json');
    fs.writeFileSync(inputPath, JSON.stringify({ tags: ['hard'], cap_usd: null }));
    const cliNull = classifyCli(['--input', inputPath, '--providers', 'anthropic,openai,google'], env);
    expect(cliNull.code).toBe(0);
    expect(cliNull.out).toMatchObject({ escalate: true, cap_usd: null });
    for (const bad of [-5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => classifyEscalation({ tags: ['hard'], capUsd: bad }, { env })).toThrow(RangeError);
      expect(() => classifyEscalation({ tags: ['hard'], capUsd: bad }, { env: fixture().env })).toThrow(RangeError);
    }
    const huge = classifyEscalation({ tags: ['hard'], capUsd: 1e307, providers: ['anthropic', 'openai', 'google'] }, { env });
    expect(Number.isFinite(huge.cap_usd)).toBe(true);
    expect(JSON.parse(JSON.stringify(huge)).cap_usd).toBe(1e307);
  });

  test.skipIf(process.platform === 'win32')('gstack-config auto_escalate and Google agent_model families round-trip and reject invalid writes', () => {
    const { env, state } = fixture();
    expect(runConfigCli(['get', 'auto_escalate'], env)).toMatchObject({ code: 0, stdout: 'off' });
    expect(classifyCli(['--tag', 'p0'], env).out).toMatchObject({ escalate: false, reason: 'auto_escalate_disabled' });

    expect(runConfigCli(['set', 'auto_escalate', 'on'], env).code).toBe(0);
    expect(runConfigCli(['get', 'auto_escalate'], env)).toMatchObject({ code: 0, stdout: 'on' });
    expect(classifyCli(['--tag', 'p0', '--providers', 'anthropic,openai,google'], env).out).toMatchObject({
      escalate: true,
      tier: 'tier1_preflight',
      tag: 'escalated:mission-critical',
    });

    const before = fs.readFileSync(path.join(state, 'config.yaml'), 'utf8');
    const bad = runConfigCli(['set', 'auto_escalate', 'maybe'], env);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain('Valid values: on, off');
    expect(fs.readFileSync(path.join(state, 'config.yaml'), 'utf8')).toBe(before);

    expect(runConfigCli(['unset', 'auto_escalate'], env).code).toBe(0);
    expect(runConfigCli(['get', 'auto_escalate'], env)).toMatchObject({ code: 0, stdout: 'off' });
    expect(classifyCli(['--tag', 'p0'], env).out).toMatchObject({ escalate: false, reason: 'auto_escalate_disabled' });

    expect(runConfigCli(['set', 'agent_model', 'neon'], env).code).toBe(0);
    const badCarbon = runConfigCli(['set', 'agent_model', 'carbon'], env);
    expect(badCarbon.code).toBe(1);
    expect(badCarbon.stderr).toContain('read-only audits');
    const badCarbonFull = runConfigCli(['set', 'agent_model', 'google/gemini-4-carbon'], env);
    expect(badCarbonFull.code).toBe(1);
    expect(badCarbonFull.stderr).toContain('read-only audits');
  });

  test('agent_model resolver refuses audit-only carbon family and model id', () => {
    expect(parseAgentModel('carbon')).toBeNull();
    expect(parseAgentModel('google/gemini-4-carbon')).toBeNull();
    expect(parseAgentModel('neon')).toMatchObject({ kind: 'model', provider: 'google', model: 'gemini-4-neon', family: 'neon' });
    const { env } = fixture('agent_model: carbon\n');
    expect(() => resolveAgentModel({ env })).toThrow(AgentModelError);
    expect(() => resolveAgentModel({ env })).toThrow(/read-only audits/);
  });

  test('bare classify with no inputs returns reason no_inputs instead of no_escalation_trigger', () => {
    const { env } = enabledFixture();
    const res = classifyCli([], env);
    expect(res.code).toBe(0);
    expect(res.out).toMatchObject({ escalate: false, tier: 'none', trigger: null, reason: 'no_inputs' });
  });

  test('--git-diff handles paths with spaces and non-ASCII characters without quoting corruption', () => {
    const { root, env } = enabledFixture();
    const repo = path.join(root, 'repo-utf8');
    fs.mkdirSync(repo, { recursive: true });
    const git = (args: string[]) => {
      const r = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8', timeout: 30_000 });
      expect(r.status, r.stderr).toBe(0);
    };
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(repo, 'README.md'), '# utf8\n');
    git(['add', 'README.md']);
    git(['commit', '-m', 'seed']);
    fs.mkdirSync(path.join(repo, 'src', 'auth'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'auth', 'jwt caf\u00e9.ts'), 'export const x = 1;\n');
    const { code, out } = classifyCli(['--git-diff', '--base', 'main', '--providers', 'anthropic,openai,google'], env, repo);
    expect(code).toBe(0);
    expect(out).toMatchObject({ tier: 'tier1_preflight', trigger: 'risk_surface:auth_security', escalate: true });
  });

  test('provider-qualified *_id fields, cross-family review_model for Codex builders, fractional cap floor, and env opt-out over malformed config', () => {
    const { env } = enabledFixture();
    const codexMulti = classifyEscalation({
      paths: ['src/auth/jwt.ts'],
      providers: ['anthropic', 'openai', 'google'],
      builderProvider: 'openai',
      capUsd: 25.75,
    }, { env });
    expect(codexMulti).toMatchObject({
      escalate: true,
      build_model: 'claude-fable-5-2',
      build_model_id: 'anthropic/claude-fable-5-2',
      review_model: 'gemini-4-carbon',
      review_model_id: 'google/gemini-4-carbon',
      review_cross_family: true,
      audit_model_ids: ['anthropic/claude-fable-5-2', 'openai/gpt-6.3-astra', 'google/gemini-4-carbon'],
      cap_usd: 25.75,
      next_hops: 1,
    });
    expect(codexMulti.review_model_id?.split('/')[0]).not.toBe(codexMulti.build_model_id?.split('/')[0]);

    const codexDual = classifyEscalation({
      paths: ['src/auth/jwt.ts'],
      providers: ['anthropic', 'openai'],
      builderProvider: 'openai',
    }, { env });
    expect(codexDual).toMatchObject({
      escalate: true,
      provider_mode: 'claude_codex',
      build_model_id: 'anthropic/claude-fable-5-2',
      review_model_id: 'openai/gpt-6.3-astra',
      review_cross_family: true,
    });
    expect(codexDual.review_model_id?.split('/')[0]).not.toBe(codexDual.build_model_id?.split('/')[0]);

    const singleOnly = classifyEscalation({ paths: ['src/auth/jwt.ts'], providers: ['anthropic'] }, { env });
    expect(singleOnly.review_cross_family).toBe(false);

    const badCfgEnvOptOut = fixture('model_smart_openai: bad id!!\n', { GSTACK_AUTO_ESCALATE: 'off' });
    expect(classifyEscalation({ tags: ['p0'] }, { env: badCfgEnvOptOut.env })).toMatchObject({
      escalate: false,
      reason: 'auto_escalate_disabled',
    });
  });

  test('staged and committed renames preserve both source and destination risk paths', () => {
    const { root, env } = enabledFixture();
    const repo = path.join(root, 'repo-rename');
    fs.mkdirSync(path.join(repo, 'src', 'auth'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'core'), { recursive: true });
    const git = (args: string[]) => {
      const r = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8', timeout: 30_000 });
      expect(r.status, r.stderr).toBe(0);
    };
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(repo, 'src', 'auth', 'session.ts'), 'export const s = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'core', 'plain.ts'), 'export const p = 1;\n');
    git(['add', '.']);
    git(['commit', '-m', 'seed']);

    git(['checkout', '-b', 'feat/rename-out']);
    git(['mv', 'src/auth/session.ts', 'src/core/moved.ts']);
    const stagedOut = classifyCli(['--git-diff', '--base', 'main', '--providers', 'anthropic,openai,google'], env, repo);
    expect(stagedOut.code).toBe(0);
    expect(stagedOut.out).toMatchObject({ escalate: true, trigger: 'risk_surface:auth_security' });

    git(['commit', '-m', 'move session out of auth']);
    const committedOut = classifyCli(['--git-diff', '--base', 'main', '--providers', 'anthropic,openai,google'], env, repo);
    expect(committedOut.code).toBe(0);
    expect(committedOut.out).toMatchObject({ escalate: true, trigger: 'risk_surface:auth_security' });
  });

  test('tracked .gstack gate policies trigger storage_sync_merge, custom OPENAI endpoints fail closed, and dash-prefixed --base is rejected', () => {
    const { root, env } = enabledFixture();
    for (const gatePath of ['.gstack/ship-policy.json', '.gstack/pregate.json']) {
      const gate = classifyEscalation({ paths: [gatePath], providers: ['anthropic', 'openai', 'google'] }, { env });
      expect(gate).toMatchObject({
        escalate: true,
        tier: 'tier1_preflight',
        trigger: 'risk_surface:storage_sync_merge_gate',
        tag: 'escalated:mission-critical',
      });
    }

    const billingCheckout = classifyEscalation({ paths: ['src/stripe-checkout/handler.ts'], providers: ['anthropic', 'openai'] }, { env });
    expect(billingCheckout).toMatchObject({ escalate: true, trigger: 'risk_surface:money_billing' });

    const customOpenAIEnv = enabledFixture({ OPENAI_API_KEY: 'sk-test', OPENAI_BASE_URL: 'https://proxy.example.com/v1' }).env;
    expect(detectAvailableProviders(customOpenAIEnv)).toEqual([]);
    expect(classifyEscalation({ paths: ['src/auth/jwt.ts'] }, { env: customOpenAIEnv })).toMatchObject({
      escalate: false,
      reason: 'custom_provider_endpoint',
    });

    const codexCustomDir = path.join(root, 'codex-custom');
    fs.mkdirSync(codexCustomDir, { recursive: true });
    fs.writeFileSync(path.join(codexCustomDir, 'config.toml'), 'model_provider = "azure"\n');
    const customCodexEnv = fixture(undefined, { CODEX_HOME: codexCustomDir }).env;
    expect(detectAvailableProviders(customCodexEnv)).toEqual([]);

    const badBase = modelsMain(['classify', '--base=-Ofoo', '--json'], env);
    expect(badBase.code).toBe(2);
    expect(JSON.parse(badBase.stdout).ok).toBe(false);
  });

  test('high-risk spend/budget/pricing/preflight/lease/containment/crypto/archive paths escalate while routine/test paths stay quiet', () => {
    const { env } = enabledFixture();
    const cases: Array<[string, string]> = [
      ['lib/ship-budget.ts', 'risk_surface:money_billing'],
      ['lib/ship-preflight.ts', 'risk_surface:storage_sync_merge_gate'],
      ['crew/lib/crew-local-spend.ts', 'risk_surface:money_billing'],
      ['lib/pricing.ts', 'risk_surface:money_billing'],
      ['src/model-prices.ts', 'risk_surface:money_billing'],
      ['lib/path-containment.ts', 'risk_surface:auth_security'],
      ['src/eval-contamination.ts', 'risk_surface:auth_security'],
      ['browse/src/pty-session-lease.ts', 'risk_surface:storage_sync_merge_gate'],
      ['src/crypto/x25519.ts', 'risk_surface:auth_security'],
      ['src/keys/ed25519.ts', 'risk_surface:auth_security'],
      ['src/aead-cipher.ts', 'risk_surface:auth_security'],
      ['src/s3/upload.ts', 'risk_surface:storage_sync_merge_gate'],
      ['src/archive/archive.ts', 'risk_surface:storage_sync_merge_gate'],
    ];
    for (const [p, expectedTrigger] of cases) {
      const out = classifyEscalation({ paths: [p], providers: ['anthropic', 'openai', 'google'] }, { env });
      expect(out, p).toMatchObject({
        escalate: true,
        tier: 'tier1_preflight',
        trigger: expectedTrigger,
        tag: 'escalated:mission-critical',
      });
    }

    const routineControls = [
      ['test/ship-budget.test.ts', 'tests/ledger/spend.test.ts', 'docs/ship-budget.md', 'archive/README.md', 'wiki/pricing.md'],
      ['src/ui/ArchiveButton.tsx', 'src/utils/release-notes.ts', 'src/components/Card.tsx'],
    ];
    for (const paths of routineControls) {
      expect(classifyEscalation({ paths, providers: ['anthropic', 'openai', 'google'] }, { env }).escalate, paths.join(',')).toBe(false);
    }
  });

  test('domain risk tags escalate as mission-critical', () => {
    const { env } = enabledFixture();
    for (const tag of ['security', 'auth', 'billing', 'money', 'storage', 'migration', 'migrations', 'critical']) {
      const out = classifyEscalation({ tags: [tag], paths: ['src/trial/env.ts'] }, { env });
      expect(out, tag).toMatchObject({
        escalate: true,
        tier: 'tier1_preflight',
        trigger: `explicit_tag:${tag}`,
        tag: 'escalated:mission-critical',
      });
    }
  });

  test('agent-loaded skill/prompt Markdown counts as code while human docs and wiki stay excluded', () => {
    const { env } = enabledFixture();
    const spendTemplates = classifyEscalation({
      paths: [
        'captain/templates/CREW.md',
        'captain/templates/spend-audit.md',
        'captain/templates/spend-ceiling.md',
        'capy/skill/gstack/captain.md',
        'capy/skill/gstack/factory.md',
      ],
      providers: ['anthropic', 'openai', 'google'],
    }, { env });
    expect(spendTemplates).toMatchObject({
      escalate: true,
      tier: 'tier1_preflight',
      trigger: 'risk_surface:money_billing',
      tag: 'escalated:mission-critical',
    });

    const carefulSkill = classifyEscalation({
      paths: ['careful/SKILL.md'],
      providers: ['anthropic', 'openai', 'google'],
    }, { env });
    expect(carefulSkill).toMatchObject({
      escalate: true,
      tier: 'tier1_preflight',
      trigger: 'risk_surface:auth_security',
      tag: 'escalated:mission-critical',
    });

    const crossSystemSkills = classifyEscalation({
      paths: [
        'autoplan/SKILL.md', 'autoplan/DRIVER.md', 'autoplan/sections/preamble.md',
        'ship/SKILL.md', 'ship/sections/preamble.md', 'ship/sections/apple-release.md',
        'capy/skill/gstack/SKILL.md', 'capy/skill/gstack/captain.md', 'capy/skill/gstack/factory.md',
        'prompts/system.md', 'AGENTS.md',
      ],
      providers: ['anthropic', 'openai', 'google'],
    }, { env });
    expect(crossSystemSkills).toMatchObject({
      escalate: true,
      tier: 'tier1_preflight',
      trigger: 'cross_system_refactor',
      tag: 'escalated:hard',
    });

    const humanDocs = classifyEscalation({
      paths: [
        'docs/SKILL.md', 'docs/spend.md', 'wiki/auth.md', 'README.md', 'CHANGELOG.md',
        'test/fixtures/SKILL.md', 'reports/spend-audit.md',
      ],
      providers: ['anthropic', 'openai', 'google'],
    }, { env });
    expect(humanDocs.escalate).toBe(false);
  });

  test('2-provider anthropic,google and openai,google with --builder-provider google never route review to google', () => {
    const { env } = enabledFixture();

    const agGoogle = classifyEscalation({
      paths: ['src/auth/jwt.ts'],
      providers: ['anthropic', 'google'],
      builderProvider: 'google',
    }, { env });
    expect(agGoogle).toMatchObject({
      escalate: true,
      provider_mode: 'anthropic_google',
      build_model_id: 'anthropic/claude-fable-5-2',
      review_model_id: 'anthropic/claude-fable-5-2',
      review_cross_family: false,
    });

    const ogGoogle = classifyEscalation({
      paths: ['src/auth/jwt.ts'],
      providers: ['openai', 'google'],
      builderProvider: 'google',
    }, { env });
    expect(ogGoogle).toMatchObject({
      escalate: true,
      provider_mode: 'openai_google',
      build_model_id: 'openai/gpt-6.3-astra',
      review_model_id: 'openai/gpt-6.3-astra',
      review_cross_family: false,
    });

    const agAnthropic = classifyEscalation({
      paths: ['src/auth/jwt.ts'],
      providers: ['anthropic', 'google'],
      builderProvider: 'anthropic',
    }, { env });
    expect(agAnthropic).toMatchObject({
      review_model_id: 'google/gemini-4-carbon',
      review_cross_family: true,
    });

    const ogOpenai = classifyEscalation({
      paths: ['src/auth/jwt.ts'],
      providers: ['openai', 'google'],
      builderProvider: 'openai',
    }, { env });
    expect(ogOpenai).toMatchObject({
      review_model_id: 'google/gemini-4-carbon',
      review_cross_family: true,
    });

    for (const providers of [
      ['anthropic', 'openai', 'google'],
      ['anthropic', 'google'],
      ['openai', 'google'],
      ['google'],
    ] as EscalationProvider[][]) {
      const plan = selectEscalationModels(providers, 'google');
      expect(plan.review_model_id?.startsWith('google/'), providers.join(',')).not.toBe(true);
    }
  });

  test('gstack-models classify --model classifies particle-1 variants with overlay, rung, and split routing', () => {
    const { env } = fixture();
    for (const args of [
      ['classify', '--model', 'particle-1'],
      ['classify', '--model', 'particle/particle-1'],
      ['classify', '--model=particle/particle-1', '--json'],
      ['classify', '--model', 'particle'],
    ]) {
      const res = runModelsCli(args, env);
      expect(res.code, args.join(' ') + res.stderr).toBe(0);
      expect(res.stderr).toBe('');
      expect(JSON.parse(res.stdout)).toMatchObject({
        schemaVersion: 1,
        command: 'classify',
        offline: true,
        model: 'particle-1',
        provider: 'particle',
        family: 'particle',
        provider_family: 'deepseek',
        overlay: 'particle',
        overlay_path: 'model-overlays/particle.md',
        rung: 'light',
        loadout: 'lean',
        routing: {
          recommended_for: ['bounded_bug_fix', 'structural_refactor', 'rfc_ambiguity_check'],
          escalate_to_frontier_for: ['multi_file_code_review'],
        },
      });
    }

    expect(classifyModel('particle-ai/particle-1')).toMatchObject({
      model: 'particle-1',
      provider: 'particle-ai',
      family: 'particle',
      provider_family: 'deepseek',
      overlay: 'particle',
      overlay_path: 'model-overlays/particle.md',
      rung: 'light',
    });

    expect(classifyModel('openrouter/particle-ai/particle-1')).toMatchObject({
      model: 'particle-1',
      provider: 'particle-ai',
      family: 'particle',
      provider_family: 'deepseek',
      overlay: 'particle',
      rung: 'light',
    });

    expect(classifyModel('anthropic/claude-opus-5-6')).toMatchObject({
      model: 'claude-opus-5-6',
      provider: 'anthropic',
      family: 'opus',
      provider_family: 'anthropic',
      overlay: 'claude',
      overlay_path: 'model-overlays/claude.md',
      rung: 'strong',
      routing: {
        recommended_for: ['general_engineering', 'multi_file_code_review'],
        escalate_to_frontier_for: [],
      },
    });

    expect(classifyModel('openrouter/particle-1-latest')).toMatchObject({
      family: 'particle',
      provider: 'particle',
      provider_family: 'deepseek',
      overlay: 'particle',
      rung: 'light',
    });

    expect(classifyModel('deepseek/particle-1')).toMatchObject({
      family: null,
      overlay: null,
      overlay_path: null,
      rung: 'unknown',
    });

    expect(classifyModel('openai/particle-1')).toMatchObject({
      provider: 'openai',
      family: null,
      overlay: null,
      overlay_path: null,
      routing: { recommended_for: [], escalate_to_frontier_for: [] },
    });

    expect(classifyModel('anthropic/particle-1')).toMatchObject({
      provider: 'anthropic',
      provider_family: 'anthropic',
      family: null,
      overlay: null,
      overlay_path: null,
      routing: { recommended_for: [], escalate_to_frontier_for: [] },
    });

    expect(classifyModel('particle-not-a-model')).toMatchObject({
      family: null,
      overlay: null,
      overlay_path: null,
      rung: 'unknown',
    });

    expect(classifyModel('custom-vendor/unknown-9')).toMatchObject({
      model: 'unknown-9',
      provider: 'custom-vendor',
      family: null,
      provider_family: null,
      overlay: null,
      overlay_path: null,
      rung: 'unknown',
      loadout: 'lean',
    });

    // Fail closed on missing/duplicate --model and stray positional arguments (never hide a path)
    expect(modelsMain(['classify', '--model'], env).code).toBe(2);
    expect(modelsMain(['classify', '--model', '--json'], env).code).toBe(2);
    expect(modelsMain(['classify', '--model=a\tb'], env).code).toBe(2);
    expect(modelsMain(['classify', '--model', 'particle-1', '--model', 'opus'], env).code).toBe(2);
    expect(modelsMain(['classify', 'particle-1'], env).code).toBe(2);
    expect(modelsMain(['classify', '--paths', 'README.md', 'src/auth/jwt.ts'], env).code).toBe(2);
    expect(modelsMain(['classify', 'src/auth/jwt.ts', '--providers', 'anthropic,openai'], env).code).toBe(2);
  });

  test('particle-1 split routing keeps routine fixes local and escalates code review and risk surfaces to frontier', () => {
    const { env } = enabledFixture();

    const boundedFix = classifyCli(['--model', 'particle/particle-1', '--paths', 'src/utils/format.ts', '--tag', 'bug-fix'], env);
    expect(boundedFix.code).toBe(0);
    expect(boundedFix.out).toMatchObject({
      escalate: false,
      tier: 'none',
      reason: 'no_escalation_trigger',
    });

    const particleReview = classifyCli(['--model', 'particle/particle-1', '--tag', 'review', '--providers', 'anthropic,openai,google'], env);
    expect(particleReview.code).toBe(0);
    expect(particleReview.out).toMatchObject({
      escalate: true,
      tier: 'tier1_preflight',
      trigger: 'split_routing:multi_file_code_review',
      tag: 'escalated:hard',
      build_model_id: 'anthropic/claude-fable-5-2',
      review_model_id: 'openai/gpt-6.3-astra',
      review_cross_family: true,
    });

    const envParticleReview = classifyEscalation(
      { tags: ['code-review'], providers: ['anthropic', 'openai', 'google'] },
      { env: { ...env, GSTACK_MODEL: 'particle/particle-1' } },
    );
    expect(envParticleReview).toMatchObject({
      escalate: true,
      trigger: 'split_routing:multi_file_code_review',
      tag: 'escalated:hard',
    });

    const frontierReview = classifyCli(['--builder-provider', 'anthropic', '--tag', 'review', '--providers', 'anthropic,openai,google'], env);
    expect(frontierReview.code).toBe(0);
    expect(frontierReview.out).toMatchObject({
      escalate: false,
      reason: 'no_escalation_trigger',
    });

    // Multi-file code review escalates; single doc/code file does not falsely fire multi-file review trigger
    const particleMultiFileReview = classifyCli(
      ['--model', 'particle-ai/particle-1', '--builder-provider', 'deepseek', '--tag', 'code-review', '--paths', 'src/a.ts,src/b.ts', '--providers', 'anthropic,openai,google'],
      env,
    );
    expect(particleMultiFileReview.code).toBe(0);
    expect(particleMultiFileReview.out).toMatchObject({
      escalate: true,
      tier: 'tier1_preflight',
      trigger: 'split_routing:multi_file_code_review',
      tag: 'escalated:hard',
    });

    const particleSingleDocReview = classifyCli(['--model', 'particle-1', '--tag', 'review', '--path', 'README.md', '--providers', 'anthropic,openai,google'], env);
    expect(particleSingleDocReview.code).toBe(0);
    expect(particleSingleDocReview.out).toMatchObject({
      escalate: false,
      reason: 'no_escalation_trigger',
    });

    const particleSingleCodeReview = classifyCli(['--model', 'particle-1', '--tag', 'review', '--path', 'src/a.ts', '--providers', 'anthropic,openai,google'], env);
    expect(particleSingleCodeReview.code).toBe(0);
    expect(particleSingleCodeReview.out).toMatchObject({
      escalate: false,
      reason: 'no_escalation_trigger',
    });

    // Verified empty paths / empty --git-diff does not falsely trigger multi-file code review escalation
    const emptyPaths = classifyEscalation(
      { model: 'particle-1', tags: ['review'], paths: [], providers: ['anthropic', 'openai'] },
      { env },
    );
    expect(emptyPaths).toMatchObject({
      escalate: false,
      reason: 'no_escalation_trigger',
    });
    const cleanRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-empty-diff-'));
    try {
      const runGit = (args: string[]) => Bun.spawnSync(['git', ...args], { cwd: cleanRepo, timeout: 30_000 });
      runGit(['init']);
      runGit(['config', 'user.email', 'test@example.com']);
      runGit(['config', 'user.name', 'Test']);
      fs.writeFileSync(path.join(cleanRepo, 'a.ts'), 'export const a = 1;\n');
      runGit(['add', 'a.ts']);
      runGit(['commit', '-m', 'init']);
      const emptyDiff = modelsMain(
        ['classify', '--model', 'particle-1', '--tag', 'review', '--git-diff', '--base', 'HEAD', '--providers', 'anthropic,openai'],
        env,
        process.platform,
        cleanRepo,
      );
      expect(emptyDiff.code).toBe(0);
      expect(JSON.parse(emptyDiff.stdout)).toMatchObject({
        escalate: false,
        reason: 'no_escalation_trigger',
      });
    } finally {
      fs.rmSync(cleanRepo, { recursive: true, force: true });
    }

    // Unrecognized particle-* or particle-ai/<other> string never triggers particle split routing
    for (const bogus of ['particle-not-a-model', 'particle-ai/other-model']) {
      const particleBogus = classifyCli(['--model', bogus, '--tag', 'review', '--providers', 'anthropic,openai,google'], env);
      expect(particleBogus.code, bogus).toBe(0);
      expect(particleBogus.out, bogus).toMatchObject({
        escalate: false,
        reason: 'no_escalation_trigger',
      });
    }

    // Bare GSTACK_MODEL excludes its own provider just like slash-qualified GSTACK_MODEL
    const bareAstra = classifyCli(['--paths', 'src/auth/jwt.ts', '--providers', 'anthropic,openai,google'], { ...env, GSTACK_MODEL: 'gpt-6.2-astra' });
    const slashAstra = classifyCli(['--paths', 'src/auth/jwt.ts', '--providers', 'anthropic,openai,google'], { ...env, GSTACK_MODEL: 'openai/gpt-6.2-astra' });
    expect(bareAstra.code).toBe(0);
    expect(slashAstra.code).toBe(0);
    expect(bareAstra.out.review_model_id).toBe(slashAstra.out.review_model_id);
    expect(bareAstra.out.review_model_id).not.toMatch(/^openai\//);

    // Bare model IDs and aliases (e.g. gemini-4-neon, neon) preserve Google cross-family guard
    for (const bareGoogle of ['gemini-4-neon', 'neon', 'google/gemini-4-neon']) {
      const res = classifyCli(['--model', bareGoogle, '--tag', 'hard', '--providers', 'anthropic,google'], env);
      expect(res.code, bareGoogle).toBe(0);
      expect(res.out, bareGoogle).toMatchObject({
        escalate: true,
        provider_mode: 'anthropic_google',
        build_model_id: 'anthropic/claude-fable-5-2',
        review_model_id: 'anthropic/claude-fable-5-2',
        review_cross_family: false,
      });
    }

    const particleAuth = classifyCli(['--builder-provider', 'particle', '--paths', 'src/auth/jwt.ts', '--providers', 'anthropic,openai,google'], env);
    expect(particleAuth.code).toBe(0);
    expect(particleAuth.out).toMatchObject({
      escalate: true,
      tier: 'tier1_preflight',
      trigger: 'risk_surface:auth_security',
      tag: 'escalated:mission-critical',
      review_cross_family: true,
    });
  });
});
