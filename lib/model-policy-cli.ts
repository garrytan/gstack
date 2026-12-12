import * as path from 'node:path';
import { CODEX_EFFORT_LEVELS, MODEL_CATALOG, MODEL_CATALOG_VERSION, MODEL_PROVIDERS, MODEL_TIERS, modelCatalogSha256, type EscalationProvider, type ModelProvider, type ModelTier } from './model-catalog';
import { newestModel } from './model-families';
import {
  CODEX_MODEL_REPAIR,
  codexNativeModel,
  CUSTOM_PROVIDER_UNSCANNED,
  DOCS_PROVIDER,
  describeSelection,
  MODEL_OVERRIDE_KEYS,
  ModelPolicyError,
  modelPolicyCommands,
  readModelPolicyConfig,
  resolveAutoEscalate,
  resolveImplementationModels,
  resolvePlanReviewModel,
  type ModelPolicyConfig,
  type ModelPolicyErrorJson,
  type ModelRole,
  type ModelSelection,
  type TierChoice,
} from './model-policy';
import {
  classifyEscalation,
  classifyModel,
  detectAvailableProviders,
  ESCALATION_AUDIT_BUDGET_USD,
  ESCALATION_CAP_MAX_USD,
  ESCALATION_CAP_MIN_USD,
  MAX_ESCALATION_HOPS,
  normalizeBuilderProviderName,
  parseEscalationJson,
  parseProvidersList,
  readGitDiffPaths,
  readInputText,
  selectEscalationModels,
  type EscalationInput,
} from './model-escalation';
import { readConfigKey, type StateRootEnv } from './state-root';
import { AgentModelError, renderAgentModel, renderUxDesignModel, resolveAgentModel, resolveUxDesignModel, type AgentModelSelection, type UxDesignModelSelection } from './agent-model';

export interface ModelsCliResult {
  code: 0 | 1 | 2;
  stdout: string;
  stderr: string;
}

type CliError = (ModelPolicyErrorJson | { reason: 'usage'; problem: string; cause: string; key: null; source: null; repair: string[]; docs: string }) & { role?: ModelRole; provider?: ModelProvider };

const OFFLINE_NOTE = 'offline: no network, no paid model call and no writes; this does not prove account entitlement, CLI availability or current vendor status';
const DOCS = 'https://github.com/garrytan/gstack/blob/main/docs/model-policy.md';
const CONFIG_BIN = path.join(import.meta.dir, '..', 'bin', 'gstack-config');

export const MODELS_HELP = `Usage:
  gstack-models [list] [--json]
  gstack-models resolve --role plan-review --provider anthropic|openai [--json]
  gstack-models resolve --role implementation [--provider anthropic|openai] [--json]
  gstack-models resolve --role eval-arms [--provider anthropic|google|openai] [--json]
  gstack-models resolve --role agent [--request <model>] [--json]
  gstack-models resolve --role ux_design|design [--request <model>] [--json]
  gstack-models resolve --role escalation [--providers <list>] [--json]
  gstack-models classify [options]
  gstack-models --help

Shows which model each gstack role uses and why. It reads config.yaml, the
GSTACK_CLAUDE_MODEL / GSTACK_CODEX_MODEL environment variables and native
provider settings, then exits. It is offline: no network, no paid model call,
no writes. A resolved model is not proof that your account can use it, that
the CLI is installed, or that the vendor still offers it.

Roles:
  plan-review     The opposing-provider reviewer for plan reviews. Default tier
                  frontier. Precedence: explicit request, then
                  GSTACK_CLAUDE_MODEL (anthropic) or GSTACK_CODEX_MODEL (openai),
                  then model_<tier>_<claude|openai>, then the shipped catalog.
                  plan_review_tier=host delegates to the host CLI's own settings:
                  the model is host-controlled and unknown until the review runs.
  implementation  The model gstack recommends for implementing an approved plan.
                  Default tier smart. Precedence: explicit request, then
                  model_<tier>_<claude|openai>, then the shipped catalog.
                  Environment overrides do not apply. Without --provider both
                  provider recommendations are shown. gstack never switches your
                  session's model.
  eval-arms       The arms /eval-plan compares: defaults to the frontier eval
                  pair (claude-opus-5-5 and gemini-4-neon). Anthropic honors
                  implementation_tier and model_<tier>_claude; the default
                  Google arm stays on gemini-4-neon unless model_<tier>_openai
                  is explicitly pinned or --provider openai is passed.
                  Pricing per arm comes from lib/pricing.ts via gstack-eval-plan arms.
  agent           Default builder model for working agents (lanes, subagents,
                  backend, infrastructure, OAuth, stream proxies, VPNs, computer
                  vision/data pipelines, push notifications, tests, and plumbing):
                  your preference, not a gstack policy (e.g. google/gemini-4-neon
                  xhigh). Precedence: --request (one job, never saved), then
                  agent_model in config.yaml (this machine), then agent_model in
                  GSTACK_PREFERENCES_FILE (on Capy, preferences.yaml in the
                  gstack skill folder), then host (keep the agent's own model).
                  Values: host, a family (opus, fable, sonnet, haiku, astra, sol,
                  luna, terra, neon, particle) or <provider>/<model>. A cross-family
                  outside voice and a model under test in an eval ignore it.
  ux_design       (alias: design) Optional preference strictly for UX, UI, and
                  design views/components (specs, mockups, UI builds, design
                  polish, plus bounded hard/security escalation legs; e.g.
                  anthropic/claude-fable-5-2). Backend, infrastructure, OAuth,
                  stream proxies, VPNs, computer vision/data pipelines, push
                  notifications, tests, and plumbing MUST stay on agent_model
                  (e.g. google/gemini-4-neon xhigh). Precedence: --request (one
                  job, never saved), then ux_design_model in config.yaml (this
                  machine), then ux_design_model in GSTACK_PREFERENCES_FILE
                  (preferences.yaml), then falls back to agent_model (or host
                  when both are unset). Reports cross-family reviewer
                  families/models that exclude the authoring model's provider
                  family (never same-family review).
  escalation      Deterministic model routing for hard, broken or mission-critical
                  work. Respects auto_escalate (default off) and provider fallback;
                  keeps gemini-4-carbon strictly in read-only audits.

Classify (zero-LLM-token deterministic JSON on stdout):
  gstack-models classify --model <id> [--json]
  gstack-models classify [--model <id>] [--paths <a,b>] [--path <p>] [--git-diff [--base <ref>]]
    [--tag <t>] [--tags <a,b>] [--red-main] [--prod] [--p0]
    [--ci-failures <n>] [--review-bounces <n>] [--first-use-failures <n>]
    [--tokens <n>|--tokens-m <n>] [--hours <n>] [--green-repro]
    [--hops <n>] [--cap-usd <25..100>] [--providers <list>]
    [--builder-provider <p>] [--eval-subject] [--input <path|->] [--json]

Settings (gstack-config set|unset <key>):
  plan_review_tier       frontier | smart | host   (default frontier)
  implementation_tier    frontier | smart          (default smart)
  auto_escalate          on | off                  (default off; GSTACK_AUTO_ESCALATE)
  model_frontier_claude, model_frontier_openai,
  model_smart_claude, model_smart_openai           (default: shipped catalog ID)
  codex_effort           ${CODEX_EFFORT_LEVELS.join(' | ')}
                         (default: each gate's own effort)

Codex reasoning effort: /codex --effort <level> (one request), then
GSTACK_CODEX_EFFORT (per run), then codex_effort, then the gate's default (high
for reviews, medium for /codex consult and design direction). /spec keeps medium
inside its 120 s budget.

A detected custom Anthropic or OpenAI endpoint (Bedrock, Vertex, Foundry, a base-URL
override or a Codex model_provider) never receives a shipped public ID: set a
per-tier model, an environment override (plan-review only) or host mode.
Detection reads the environment, the env block of Claude's user, project
(.claude/settings.json, .claude/settings.local.json in the working directory
and repository root) and managed settings files, and Codex's user and system
config.toml. Project-local Codex config is not inspected.
It cannot see server-managed or MDM policy, claude --settings, or
codex -c/--profile flags: if you route those to a custom endpoint, set a
per-tier model or host mode.

Output: --json prints one JSON document (schemaVersion 1) with a selections
array and structured errors. Human diagnostics go to stderr.
Exit: 0 valid resolution (including host delegation), 1 config or selection
failure, 2 invalid usage.
Docs: ${DOCS}
`;

function usage(problem: string, json: boolean): ModelsCliResult {
  const error: CliError = { reason: 'usage', problem, cause: 'see gstack-models --help', key: null, source: null, repair: ['gstack-models --help'], docs: DOCS };
  if (json) return { code: 2, stdout: `${JSON.stringify(document(null, null, [], [error]), null, 2)}\n`, stderr: '' };
  return { code: 2, stdout: '', stderr: `gstack-models: ${problem}\n${MODELS_HELP.split('\n\n')[0]}\n` };
}

function parseProvider(value: string | undefined): ModelProvider | null {
  return value === 'anthropic' || value === 'openai' ? value : null;
}

/** The effective Codex effort override, same precedence as gstack-codex-probe check-effort; null = each gate's default. */
export function codexEffortSetting(env: StateRootEnv): { value: string | null; source: 'env' | 'config' | 'gate-default'; valid: boolean } {
  const pick = (value: string, source: 'env' | 'config') => ({ value, source, valid: (CODEX_EFFORT_LEVELS as readonly string[]).includes(value) });
  if (env.GSTACK_CODEX_EFFORT) return pick(env.GSTACK_CODEX_EFFORT, 'env');
  const stored = readConfigKey('codex_effort', env);
  return stored ? pick(stored, 'config') : { value: null, source: 'gate-default', valid: true };
}

const GOOGLE_EVAL_PRICING_URL = 'https://ai.google.dev/gemini-api/docs/pricing';
const GOOGLE_EVAL_VERIFIED_AT = '2026-12-06';

type EvalGoogleSelection = {
  role: 'eval-arms';
  provider: 'google';
  tier: ModelTier;
  tierFrom: TierChoice<ModelTier>;
  catalog: null;
  status: 'selected';
  requestedModel: string;
  source: { kind: 'eval-default'; verifiedAt: string; sourceUrl: string; label: string };
};
type CliSelection = ModelSelection | EvalGoogleSelection;

function googleEvalArmSelection(config: ModelPolicyConfig): EvalGoogleSelection {
  const model = newestModel('neon');
  const tier = config.implementationTier.value;
  return {
    role: 'eval-arms',
    provider: 'google',
    tier,
    tierFrom: config.implementationTier,
    catalog: null,
    status: 'selected',
    requestedModel: model,
    source: {
      kind: 'eval-default',
      verifiedAt: GOOGLE_EVAL_VERIFIED_AT,
      sourceUrl: GOOGLE_EVAL_PRICING_URL,
      label: `R54 frontier eval default (${model}, verified ${GOOGLE_EVAL_VERIFIED_AT})`,
    },
  };
}

function document(command: 'list' | 'resolve' | null, config: ModelPolicyConfig | null, selections: CliSelection[], errors: CliError[], env: StateRootEnv = {}) {
  return {
    schemaVersion: 1,
    command,
    ok: errors.length === 0,
    offline: true,
    note: OFFLINE_NOTE,
    configPath: config?.path ?? null,
    catalog: { version: MODEL_CATALOG_VERSION, sha256: modelCatalogSha256(), entries: MODEL_CATALOG },
    settings: config ? settingsOf(config) : null,
    tiers: config ? tiersOf(config) : null,
    codexEffort: config ? codexEffortSetting(env) : null,
    providerDetection: { scope: 'declared local settings files and environment only', unscanned: CUSTOM_PROVIDER_UNSCANNED },
    selections,
    errors,
  };
}

function settingsOf(config: ModelPolicyConfig) {
  const settings: Record<string, { value: string | null; effective: string; origin: 'config' | 'default' }> = {
    plan_review_tier: { value: config.planReviewTier.origin === 'config' ? config.planReviewTier.value : null, effective: config.planReviewTier.value, origin: config.planReviewTier.origin },
    implementation_tier: { value: config.implementationTier.origin === 'config' ? config.implementationTier.value : null, effective: config.implementationTier.value, origin: config.implementationTier.origin },
    auto_escalate: { value: config.autoEscalate.origin === 'config' ? config.autoEscalate.value : null, effective: config.autoEscalate.value, origin: config.autoEscalate.origin },
  };
  for (const entry of MODEL_CATALOG) {
    const override = config.overrides[entry.provider][entry.tier];
    settings[MODEL_OVERRIDE_KEYS[entry.provider][entry.tier]] = { value: override, effective: override ?? entry.model, origin: override ? 'config' : 'default' };
  }
  return settings;
}

function tiersOf(config: ModelPolicyConfig) {
  return MODEL_CATALOG.map(entry => ({
    tier: entry.tier,
    provider: entry.provider,
    catalogModel: entry.model,
    verifiedAt: entry.verifiedAt,
    sourceUrl: entry.sourceUrl,
    overrideKey: MODEL_OVERRIDE_KEYS[entry.provider][entry.tier],
    override: config.overrides[entry.provider][entry.tier],
    configuredModel: config.overrides[entry.provider][entry.tier] ?? entry.model,
  }));
}

function attempt(role: ModelRole, provider: ModelProvider, run: () => ModelSelection[], selections: ModelSelection[], errors: CliError[]): void {
  try {
    selections.push(...run());
  } catch (error) {
    if (!(error instanceof ModelPolicyError)) throw error;
    errors.push({ ...error.toJSON(), role, provider });
  }
}

function renderError(error: CliError): string {
  const scope = error.role ? ` (${error.role}${error.provider ? ` via ${error.provider}` : ''})` : '';
  return [
    `gstack-models: ${error.problem}${scope}`,
    `  cause: ${error.cause}`,
    ...(error.key ? [`  source: ${error.key}`] : []),
    ...error.repair.map(step => `  fix: ${step}`),
    `  docs: ${error.docs}`,
  ].join('\n') + '\n';
}

function renderSelections(role: ModelRole, config: ModelPolicyConfig, selections: ModelSelection[]): string[] {
  const choice = role === 'plan-review' ? config.planReviewTier : config.implementationTier;
  const purpose = role === 'plan-review' ? 'opposing-provider plan evaluation' : 'recommendation only; gstack never switches your session';
  const lines = [`${role}: tier ${choice.value} (${choice.origin === 'config' ? `${choice.key} in ${choice.path}` : `default; set ${choice.key}`}) - ${purpose}`];
  for (const selection of selections.filter(s => s.role === role)) {
    lines.push(`  ${describeSelection(selection)}`);
  }
  return lines;
}

function renderList(config: ModelPolicyConfig, selections: ModelSelection[], env: StateRootEnv, platform: NodeJS.Platform): string {
  const effort = codexEffortSetting(env);
  const commands = modelPolicyCommands();
  const configCommand = `'${CONFIG_BIN.replaceAll('\\', '/').replaceAll("'", "'\\''")}'`;
  const lines = [
    `gstack model policy (${OFFLINE_NOTE})`,
    `config: ${config.path}${config.exists ? '' : ' (not created yet; defaults apply)'}`,
    '',
    ...renderSelections('plan-review', config, selections),
    ...renderSelections('implementation', config, selections),
    `auto-escalation: ${config.autoEscalate.value} (${config.autoEscalate.origin === 'config' ? `auto_escalate in ${config.path}` : 'default; set auto_escalate'}) - classify with gstack-models classify`,
    '',
    `codex effort: ${effort.value ?? 'each gate\'s default'} (${effort.source === 'env' ? 'GSTACK_CODEX_EFFORT' : effort.source === 'config' ? `codex_effort in ${config.path}` : 'default; set codex_effort'})${effort.valid ? '' : effort.value === 'persistent' ? ` - unsupported for read-only outside reviews (Persistent mode is session-only via '/model --reasoning=persistent' in interactive Codex TUI); Codex calls stop before sending. Use ${CODEX_EFFORT_LEVELS.join(', ')}` : ` - invalid; Codex calls stop before sending. Use ${CODEX_EFFORT_LEVELS.join(', ')}`}; /spec keeps medium`,
    '',
    ...agentLines(env, platform),
    '',
    ...uxDesignLines(env, platform),
    '',
    `catalog v${MODEL_CATALOG_VERSION} (sha256 ${modelCatalogSha256().slice(0, 12)})`,
  ];
  for (const tier of MODEL_TIERS) {
    for (const provider of MODEL_PROVIDERS) {
      const entry = MODEL_CATALOG.find(e => e.tier === tier && e.provider === provider)!;
      const override = config.overrides[provider][tier];
      lines.push(`  ${tier.padEnd(8)} ${provider.padEnd(9)} ${entry.model.padEnd(18)} verified ${entry.verifiedAt}  ${MODEL_OVERRIDE_KEYS[provider][tier]}: ${override ?? 'unset'}`);
      lines.push(`    ${configCommand} set ${MODEL_OVERRIDE_KEYS[provider][tier]} '${override ?? entry.model}'`);
      lines.push(`    ${configCommand} unset ${MODEL_OVERRIDE_KEYS[provider][tier]}`);
    }
  }
  lines.push(
    '',
    'change (gstack-config is ' + CONFIG_BIN + '):',
    `  ${commands.useSmart}`,
    `  ${commands.useHost}`,
    `  ${commands.restoreDefault}`,
    'environment overrides GSTACK_CLAUDE_MODEL / GSTACK_CODEX_MODEL outrank plan-review tier settings',
    'custom-endpoint detection reads local settings files only; server-managed/MDM policy and CLI flags are not visible (see --help)',
  );
  return lines.join('\n') + '\n';
}

function renderEvalArms(config: ModelPolicyConfig, selections: CliSelection[]): string {
  const choice = config.implementationTier;
  const lines = [`eval-arms: tier ${choice.value} (${choice.origin === 'config' ? `${choice.key} in ${choice.path}` : `default; set ${choice.key}`}) - frontier eval arms; price them with gstack-eval-plan arms`];
  for (const s of selections) lines.push(`  ${s.provider}: ${s.requestedModel ?? 'host-controlled'}${s.provider === 'google' ? ' (fixed R54 Google frontier arm)' : ''}`);
  lines.push(`(${OFFLINE_NOTE})`);
  return lines.join('\n') + '\n';
}

function renderResolve(role: ModelRole, config: ModelPolicyConfig, selections: ModelSelection[]): string {
  const lines = renderSelections(role, config, selections);
  if (selections.some(s => s.status === 'delegated-host')) {
    lines.push('  host-controlled: gstack passes no model; the actual model is reported after the review runs');
  }
  lines.push(`(${OFFLINE_NOTE})`);
  return lines.join('\n') + '\n';
}

function agentOrError(env: StateRootEnv, platform?: NodeJS.Platform, request?: string): AgentModelSelection | { error: ReturnType<AgentModelError['toJSON']> } {
  try {
    return resolveAgentModel({ env, platform, request });
  } catch (error) {
    if (!(error instanceof AgentModelError)) throw error;
    return { error: error.toJSON() };
  }
}

function renderAgentError(error: ReturnType<AgentModelError['toJSON']>): string[] {
  return [`agent: ${error.problem}`, `  cause: ${error.cause}`, ...error.repair.map(step => `  fix: ${step}`), `  docs: ${error.docs}`];
}

/** The agent block of `list`: a bad agent_model is reported here and never fails the other roles. */
function agentLines(env: StateRootEnv, platform: NodeJS.Platform): string[] {
  const agent = agentOrError(env, platform);
  return 'error' in agent ? renderAgentError(agent.error) : renderAgentModel(agent);
}

function agentResult(env: StateRootEnv, platform: NodeJS.Platform, request: string | undefined, json: boolean): ModelsCliResult {
  const agent = agentOrError(env, platform, request);
  if ('error' in agent) {
    return json
      ? { code: 1, stdout: `${JSON.stringify({ schemaVersion: 1, command: 'resolve', ok: false, offline: true, note: OFFLINE_NOTE, agent: null, errors: [agent.error] }, null, 2)}\n`, stderr: '' }
      : { code: 1, stdout: '', stderr: renderAgentError(agent.error).map(l => `gstack-models: ${l.trimStart()}`).join('\n') + '\n' };
  }
  return json
    ? { code: 0, stdout: `${JSON.stringify({ schemaVersion: 1, command: 'resolve', ok: true, offline: true, note: OFFLINE_NOTE, agent, errors: [] }, null, 2)}\n`, stderr: '' }
    : { code: 0, stdout: [...renderAgentModel(agent), `(${OFFLINE_NOTE})`].join('\n') + '\n', stderr: '' };
}

function uxDesignOrError(env: StateRootEnv, platform?: NodeJS.Platform, request?: string): UxDesignModelSelection | { error: ReturnType<AgentModelError['toJSON']> } {
  try {
    return resolveUxDesignModel({ env, platform, request });
  } catch (error) {
    if (!(error instanceof AgentModelError)) throw error;
    return { error: error.toJSON() };
  }
}

function renderUxDesignError(error: ReturnType<AgentModelError['toJSON']>): string[] {
  return [`ux_design: ${error.problem}`, `  cause: ${error.cause}`, ...error.repair.map(step => `  fix: ${step}`), `  docs: ${error.docs}`];
}

/** The ux_design block of `list`: a bad ux_design_model is reported here and never fails the other roles. */
function uxDesignLines(env: StateRootEnv, platform: NodeJS.Platform): string[] {
  const uxDesign = uxDesignOrError(env, platform);
  return 'error' in uxDesign ? renderUxDesignError(uxDesign.error) : renderUxDesignModel(uxDesign);
}

function uxDesignResult(env: StateRootEnv, platform: NodeJS.Platform, request: string | undefined, json: boolean): ModelsCliResult {
  const uxDesign = uxDesignOrError(env, platform, request);
  if ('error' in uxDesign) {
    return json
      ? { code: 1, stdout: `${JSON.stringify({ schemaVersion: 1, command: 'resolve', ok: false, offline: true, note: OFFLINE_NOTE, ux_design: null, errors: [uxDesign.error] }, null, 2)}\n`, stderr: '' }
      : { code: 1, stdout: '', stderr: renderUxDesignError(uxDesign.error).map(l => `gstack-models: ${l.trimStart()}`).join('\n') + '\n' };
  }
  return json
    ? { code: 0, stdout: `${JSON.stringify({ schemaVersion: 1, command: 'resolve', ok: true, offline: true, note: OFFLINE_NOTE, ux_design: uxDesign, errors: [] }, null, 2)}\n`, stderr: '' }
    : { code: 0, stdout: [...renderUxDesignModel(uxDesign), `(${OFFLINE_NOTE})`].join('\n') + '\n', stderr: '' };
}

function parseNonNegativeInt(raw: string, flag: string): { value: number } | { error: string } {
  if (!/^\d+$/.test(raw.trim())) return { error: `${flag} must be a non-negative integer` };
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n)) return { error: `${flag} is out of range` };
  return { value: n };
}

function parseNonNegativeNumber(raw: string, flag: string): { value: number } | { error: string } {
  const trimmed = raw.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return { error: `${flag} must be a non-negative number` };
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return { error: `${flag} is out of range` };
  return { value: n };
}

function escalationRoleResult(
  env: StateRootEnv,
  platform: NodeJS.Platform,
  providersRaw: string | undefined,
  json: boolean,
): ModelsCliResult {
  let providers: EscalationProvider[];
  if (providersRaw !== undefined) {
    const parsed = parseProvidersList(providersRaw);
    if (!parsed || parsed.length === 0) {
      return usage(`unknown providers '${providersRaw}': use anthropic, openai, google`, json);
    }
    providers = parsed;
  } else {
    providers = detectAvailableProviders(env);
  }
  let autoEscalate;
  try {
    autoEscalate = resolveAutoEscalate({ env, platform });
  } catch (error) {
    if (!(error instanceof ModelPolicyError)) throw error;
    const errors: CliError[] = [error.toJSON()];
    return json
      ? { code: 1, stdout: `${JSON.stringify(document('resolve', null, [], errors, env), null, 2)}\n`, stderr: '' }
      : { code: 1, stdout: '', stderr: errors.map(renderError).join('') };
  }
  const plan = selectEscalationModels(providers);
  const escalation = {
    role: 'escalation' as const,
    auto_escalate: autoEscalate.value,
    auto_escalate_source: autoEscalate.source,
    ...plan,
    audit_budget_usd: ESCALATION_AUDIT_BUDGET_USD,
    cap_usd_range: [ESCALATION_CAP_MIN_USD, ESCALATION_CAP_MAX_USD] as const,
    max_hops: MAX_ESCALATION_HOPS,
  };
  if (json) {
    return {
      code: 0,
      stdout: `${JSON.stringify({ schemaVersion: 1, command: 'resolve', ok: true, offline: true, note: OFFLINE_NOTE, escalation, errors: [] }, null, 2)}\n`,
      stderr: '',
    };
  }
  const lines = [
    `escalation: auto_escalate=${autoEscalate.value} (${autoEscalate.source}) mode=${plan.provider_mode} providers=${plan.providers.join(',')}`,
    `  audit_models (<$${ESCALATION_AUDIT_BUDGET_USD} blind read-only): ${plan.audit_models.join(', ')}`,
    `  build_model: ${plan.build_model}${plan.parallel_slice_model ? ` (parallel slices: ${plan.parallel_slice_model} ${plan.parallel_slice_reasoning})` : ''}`,
    `  review_model: ${plan.review_model ?? 'none'}`,
    `  guardrails: cap $${ESCALATION_CAP_MIN_USD}-$${ESCALATION_CAP_MAX_USD}/leg, max_hops=${MAX_ESCALATION_HOPS}, eval-subject immune`,
    `(${OFFLINE_NOTE})`,
  ];
  return { code: 0, stdout: lines.join('\n') + '\n', stderr: '' };
}

interface ParsedClassifyArgs {
  jsonFlag: boolean;
  modelArg?: string;
  paths: string[];
  tags: string[];
  useGitDiff: boolean;
  gitBase?: string;
  inputFile?: string;
  cliOverrides: Partial<EscalationInput>;
}

function parseClassifyArgs(args: string[]): ParsedClassifyArgs | ModelsCliResult {
  const jsonFlag = args.includes('--json');
  const rest = [...args];
  let modelArg: string | undefined;
  const paths: string[] = [];
  const tags: string[] = [];
  let useGitDiff = false;
  let gitBase: string | undefined;
  let inputFile: string | undefined;
  const cliOverrides: Partial<EscalationInput> = {};

  const takeValue = (name: string, inline: string | undefined): string | null => {
    const val = inline ?? rest.shift();
    if (val === undefined || val === '') return null;
    if (name !== '--input' && val.startsWith('--')) return null;
    return val;
  };

  while (rest.length) {
    const arg = rest.shift()!;
    if (arg === '--json') continue;
    if (arg === '--git-diff') { useGitDiff = true; continue; }
    if (arg === '--red-main') { cliOverrides.redMain = true; continue; }
    if (arg === '--prod') { cliOverrides.prod = true; continue; }
    if (arg === '--p0') { cliOverrides.p0 = true; continue; }
    if (arg === '--green-repro') { cliOverrides.greenRepro = true; continue; }
    if (arg === '--no-green-repro') { cliOverrides.greenRepro = false; continue; }
    if (arg === '--eval-subject') { cliOverrides.evalSubject = true; continue; }
    if (!arg.startsWith('-')) return usage(`unknown argument '${arg}' for classify`, jsonFlag);

    const eq = arg.indexOf('=');
    const name = eq >= 0 ? arg.slice(0, eq) : arg;
    const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
    const value = takeValue(name, inline);

    if (name === '--path') {
      if (value === null) return usage('--path needs a value', jsonFlag);
      paths.push(value);
    } else if (name === '--paths') {
      if (value === null) return usage('--paths needs a value', jsonFlag);
      paths.push(...value.split(',').map(p => p.trim()).filter(Boolean));
    } else if (name === '--base') {
      if (value === null || value.startsWith('-')) return usage('--base needs a non-option ref value', jsonFlag);
      gitBase = value;
      useGitDiff = true;
    } else if (name === '--tag' || name === '--tags' || name === '--label' || name === '--labels') {
      if (value === null) return usage(`${name} needs a value`, jsonFlag);
      tags.push(...value.split(',').map(t => t.trim()).filter(Boolean));
    } else if (name === '--ci-failures' || name === '--test-failures' || name === '--fix-failures') {
      if (value === null) return usage(`${name} needs a value`, jsonFlag);
      const parsed = parseNonNegativeInt(value, name);
      if ('error' in parsed) return usage(parsed.error, jsonFlag);
      cliOverrides.ciFailures = parsed.value;
    } else if (name === '--review-bounces') {
      if (value === null) return usage('--review-bounces needs a value', jsonFlag);
      const parsed = parseNonNegativeInt(value, name);
      if ('error' in parsed) return usage(parsed.error, jsonFlag);
      cliOverrides.reviewBounces = parsed.value;
    } else if (name === '--first-use-failures') {
      if (value === null) return usage('--first-use-failures needs a value', jsonFlag);
      const parsed = parseNonNegativeInt(value, name);
      if ('error' in parsed) return usage(parsed.error, jsonFlag);
      cliOverrides.firstUseFailures = parsed.value;
    } else if (name === '--tokens' || name === '--tokens-m') {
      if (value === null) return usage(`${name} needs a value`, jsonFlag);
      const parsed = parseNonNegativeNumber(value, name);
      if ('error' in parsed) return usage(parsed.error, jsonFlag);
      cliOverrides.ownTokens = name === '--tokens-m' ? parsed.value * 1_000_000 : parsed.value;
    } else if (name === '--hours' || name === '--elapsed-hours' || name === '--elapsed-minutes') {
      if (value === null) return usage(`${name} needs a value`, jsonFlag);
      const parsed = parseNonNegativeNumber(value, name);
      if ('error' in parsed) return usage(parsed.error, jsonFlag);
      cliOverrides.workingHours = name === '--elapsed-minutes' ? parsed.value / 60 : parsed.value;
    } else if (name === '--hops') {
      if (value === null) return usage('--hops needs a value', jsonFlag);
      const parsed = parseNonNegativeInt(value, name);
      if ('error' in parsed) return usage(parsed.error, jsonFlag);
      cliOverrides.hops = parsed.value;
    } else if (name === '--cap-usd') {
      if (value === null) return usage('--cap-usd needs a value', jsonFlag);
      const parsed = parseNonNegativeNumber(value, name);
      if ('error' in parsed) return usage(parsed.error, jsonFlag);
      if (parsed.value < ESCALATION_CAP_MIN_USD || parsed.value > ESCALATION_CAP_MAX_USD) {
        return usage(`--cap-usd must be between ${ESCALATION_CAP_MIN_USD} and ${ESCALATION_CAP_MAX_USD}`, jsonFlag);
      }
      cliOverrides.capUsd = parsed.value;
    } else if (name === '--providers' || name === '--provider') {
      if (value === null) return usage(`${name} needs a value`, jsonFlag);
      const parsed = parseProvidersList(value);
      if (!parsed || parsed.length === 0) return usage(`unknown providers '${value}': use anthropic, openai, google`, jsonFlag);
      cliOverrides.providers = parsed;
    } else if (name === '--model') {
      if (modelArg !== undefined) return usage('--model given twice', jsonFlag);
      if (value === null || value.startsWith('-')) return usage('--model needs a value', jsonFlag);
      if (/[\x00-\x1f\x7f\s]/.test(value)) return usage(`invalid model id '${value}'`, jsonFlag);
      modelArg = value;
    } else if (name === '--builder-provider') {
      if (value === null) return usage('--builder-provider needs a value', jsonFlag);
      const parsed = normalizeBuilderProviderName(value);
      if (!parsed) return usage(`unknown builder provider '${value}': use anthropic, openai, google, particle, or deepseek`, jsonFlag);
      cliOverrides.builderProvider = parsed;
    } else if (name === '--input') {
      if (value === null) return usage('--input needs a path or -', jsonFlag);
      inputFile = value;
    } else {
      return usage(`unknown argument '${arg}' for classify`, jsonFlag);
    }
  }
  return { jsonFlag, modelArg, paths, tags, useGitDiff, gitBase, inputFile, cliOverrides };
}

function runClassify(args: string[], env: StateRootEnv, platform: NodeJS.Platform, cwd: string): ModelsCliResult {
  const parsed = parseClassifyArgs(args);
  if ('code' in parsed) return parsed;
  const { jsonFlag, modelArg, paths, tags, useGitDiff, gitBase, inputFile, cliOverrides } = parsed;

  const hasEscalationArgs = paths.length > 0
    || tags.length > 0
    || useGitDiff
    || inputFile !== undefined
    || Object.keys(cliOverrides).length > 0;
  if (modelArg !== undefined && !hasEscalationArgs) {
    return { code: 0, stdout: `${JSON.stringify(classifyModel(modelArg), null, 2)}\n`, stderr: '' };
  }

  let baseInput: EscalationInput = {};
  if (inputFile !== undefined) {
    try {
      baseInput = parseEscalationJson(readInputText(inputFile));
    } catch (error) {
      const msg = (error as Error).message;
      return jsonFlag
        ? { code: 1, stdout: `${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`, stderr: '' }
        : { code: 1, stdout: '', stderr: `gstack-models classify: ${msg}\n` };
    }
  }

  let gitPaths: string[] = [];
  if (useGitDiff) {
    try {
      gitPaths = readGitDiffPaths(cwd, gitBase);
    } catch (error) {
      const msg = (error as Error).message;
      return jsonFlag
        ? { code: 1, stdout: `${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`, stderr: '' }
        : { code: 1, stdout: '', stderr: `gstack-models classify: ${msg}\n` };
    }
  }

  const hasPathEvidence = paths.length > 0 || useGitDiff || baseInput.paths !== undefined;
  const merged: EscalationInput = {
    ...baseInput,
    ...cliOverrides,
    ...(modelArg !== undefined ? { model: modelArg } : {}),
    ...(hasPathEvidence ? { paths: [...(baseInput.paths ?? []), ...gitPaths, ...paths] } : {}),
    tags: [...(baseInput.tags ?? []), ...tags],
  };

  try {
    const decision = classifyEscalation(merged, { env, platform });
    return { code: 0, stdout: `${JSON.stringify(decision, null, 2)}\n`, stderr: '' };
  } catch (error) {
    if (!(error instanceof ModelPolicyError)) throw error;
    const errors: CliError[] = [error.toJSON()];
    return jsonFlag
      ? { code: 1, stdout: `${JSON.stringify(document(null, null, [], errors, env), null, 2)}\n`, stderr: '' }
      : { code: 1, stdout: '', stderr: errors.map(renderError).join('') };
  }
}

export function modelsMain(args: string[], env: StateRootEnv = process.env, platform: NodeJS.Platform = process.platform, cwd: string = process.cwd()): ModelsCliResult {
  const json = args.includes('--json');
  if (args.includes('--help') || args.includes('-h')) return { code: 0, stdout: MODELS_HELP, stderr: '' };
  const rest = [...args];
  const command = rest[0] === undefined || rest[0].startsWith('--') ? 'list' : rest.shift()!;
  if (command === 'classify') return runClassify(rest, env, platform, cwd);
  if (command !== 'list' && command !== 'resolve') return usage(`unknown command '${command}'`, json);
  const options: Record<string, string> = {};
  while (rest.length) {
    const arg = rest.shift()!;
    if (arg === '--json') continue;
    const [name, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    if (command === 'list' || (name !== '--role' && name !== '--provider' && name !== '--providers' && name !== '--request')) return usage(`unknown argument '${arg}' for ${command}`, json);
    if (options[name] !== undefined) return usage(`${name} given twice`, json);
    const value = inline ?? rest.shift();
    if (value === undefined || value === '' || value.startsWith('--')) return usage(`${name} needs a value`, json);
    options[name] = value;
  }
  const role = options['--role'];
  const providerArg = options['--provider'];
  const providersArg = options['--providers'];
  const provider = parseProvider(providerArg);
  const canonicalRole = role === 'design' ? 'ux_design' : role;
  if (command === 'resolve') {
    if (canonicalRole !== 'plan-review' && canonicalRole !== 'implementation' && canonicalRole !== 'eval-arms' && canonicalRole !== 'agent' && canonicalRole !== 'ux_design' && canonicalRole !== 'escalation') {
      return usage(role === undefined ? 'resolve needs --role plan-review|implementation|eval-arms|agent|ux_design|design|escalation' : role === 'outside-voice' ? "unknown role 'outside-voice': the outside voice follows the harness, not the model policy (docs/model-policy.md#your-model-preference); use plan-review, implementation, eval-arms, agent, ux_design (alias design) or escalation" : `unknown role '${role}': use plan-review, implementation, eval-arms, agent, ux_design (alias design) or escalation`, json);
    }
    if (canonicalRole === 'agent') {
      if (providerArg !== undefined || providersArg !== undefined) return usage('resolve --role agent takes no --provider; the preference names its provider', json);
      return agentResult(env, platform, options['--request'], json);
    }
    if (canonicalRole === 'ux_design') {
      if (providerArg !== undefined || providersArg !== undefined) return usage('resolve --role ux_design takes no --provider; the preference names its provider', json);
      return uxDesignResult(env, platform, options['--request'], json);
    }
    if (canonicalRole === 'escalation') {
      if (options['--request'] !== undefined) return usage('--request applies only to --role agent or --role ux_design', json);
      return escalationRoleResult(env, platform, providersArg ?? providerArg, json);
    }
    if (providersArg !== undefined) return usage('--providers applies only to --role escalation', json);
    if (options['--request'] !== undefined) return usage('--request applies only to --role agent or --role ux_design', json);
    const evalGoogleProvider = role === 'eval-arms' && providerArg === 'google';
    if (providerArg !== undefined && !provider && !evalGoogleProvider) return usage(role === 'eval-arms' ? `unknown provider '${providerArg}': use anthropic, google or openai` : `unknown provider '${providerArg}': use anthropic or openai`, json);
    if (role === 'plan-review' && !provider) return usage('resolve --role plan-review needs --provider anthropic|openai (the opposing provider for your host)', json);
  }

  let config: ModelPolicyConfig;
  try {
    config = readModelPolicyConfig({ env, platform });
  } catch (error) {
    if (!(error instanceof ModelPolicyError)) throw error;
    const errors: CliError[] = [error.toJSON()];
    return json
      ? { code: 1, stdout: `${JSON.stringify(document(command, null, [], errors), null, 2)}\n`, stderr: '' }
      : { code: 1, stdout: '', stderr: errors.map(renderError).join('') };
  }

  const codexModel = codexNativeModel({ kind: 'exec', env });
  const nativeModel = () => {
    try {
      return codexModel();
    } catch (error) {
      if (error instanceof ModelPolicyError) throw error;
      throw new ModelPolicyError({ reason: 'native_provider_unresolved', problem: 'gstack cannot read the model your Codex config.toml names', cause: (error as Error).message, key: null, source: 'native', repair: [CODEX_MODEL_REPAIR], docs: DOCS_PROVIDER });
    }
  };
  const selections: ModelSelection[] = [];
  const cliSelections: CliSelection[] = [];
  const errors: CliError[] = [];
  if (command === 'resolve' && role === 'eval-arms') {
    if (providerArg === 'google') {
      cliSelections.push(googleEvalArmSelection(config));
    } else if (provider) {
      attempt('implementation', provider, () => resolveImplementationModels({ provider, env, platform, cwd, config }), selections, errors);
      for (const s of selections) { (s as { role: string }).role = 'eval-arms'; cliSelections.push(s); }
    } else {
      attempt('implementation', 'anthropic', () => resolveImplementationModels({ provider: 'anthropic', env, platform, cwd, config }), selections, errors);
      if (config.overrides.openai[config.implementationTier.value] !== null) {
        attempt('implementation', 'openai', () => resolveImplementationModels({ provider: 'openai', env, platform, cwd, config }), selections, errors);
        for (const s of selections) { (s as { role: string }).role = 'eval-arms'; cliSelections.push(s); }
      } else {
        for (const s of selections) { (s as { role: string }).role = 'eval-arms'; cliSelections.push(s); }
        cliSelections.push(googleEvalArmSelection(config));
      }
    }
  } else {
    const roles: ModelRole[] = command === 'list' ? ['plan-review', 'implementation'] : [role as ModelRole];
    for (const r of roles) {
      for (const p of provider ? [provider] : MODEL_PROVIDERS) {
        attempt(r, p, () => r === 'plan-review'
          ? [resolvePlanReviewModel({ provider: p, env, platform, cwd, config, ...(p === 'openai' ? { nativeModel } : {}) })]
          : resolveImplementationModels({ provider: p, env, platform, cwd, config }), selections, errors);
      }
    }
    cliSelections.push(...selections);
  }
  const code = errors.length ? 1 : 0;
  if (json) {
    const doc = document(command, config, cliSelections, errors, env);
    return { code, stdout: `${JSON.stringify(command === 'list' ? { ...doc, agent: agentOrError(env, platform), ux_design: uxDesignOrError(env, platform) } : doc, null, 2)}\n`, stderr: '' };
  }
  const stdout = command === 'list' ? renderList(config, selections, env, platform) : role === 'eval-arms' ? renderEvalArms(config, cliSelections) : renderResolve(role as ModelRole, config, selections);
  return { code, stdout, stderr: errors.map(renderError).join('') };
}
