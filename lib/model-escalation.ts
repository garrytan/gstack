import * as fs from 'node:fs';
import * as path from 'node:path';
import { ESCALATION_PROVIDERS, escalationCatalogEntry, isReadOnlyAuditOnlyModel, type EscalationProvider } from './model-catalog';
import { MODEL_FAMILIES, PARTICLE_MODEL_RE } from './model-families';
import { authorProviderFamily } from './agent-model';
import { spawnSync } from './spawn-sync';
import { detectCustomProvider, resolveAutoEscalate, type ModelPolicyConfig } from './model-policy';
import type { StateRootEnv } from './state-root';

const REPO_ROOT = path.resolve(import.meta.dir, '..');

export type EscalationTier = 'none' | 'tier1_preflight' | 'tier2_midflight';
export type EscalationTag = null | 'escalated:hard' | 'escalated:broken' | 'escalated:mission-critical';
export type EscalationProviderMode =
  | 'multi_provider'
  | 'claude_codex'
  | 'claude_only'
  | 'codex_only'
  | 'anthropic_google'
  | 'openai_google'
  | 'google_only';

export const MAX_ESCALATION_HOPS = 2 as const;
export const ESCALATION_CAP_MIN_USD = 25 as const;
export const ESCALATION_CAP_MAX_USD = 100 as const;
export const ESCALATION_AUDIT_BUDGET_USD = 5 as const;
export const TOKEN_STALL_THRESHOLD = 150_000_000 as const;
export const RUNTIME_STALL_HOURS_THRESHOLD = 2 as const;
export const CONSECUTIVE_FAILURE_THRESHOLD = 2 as const;
export const CROSS_SYSTEM_FILE_THRESHOLD = 10 as const;

export type BuilderProvider = EscalationProvider | 'particle' | 'deepseek';

export interface ModelRoutingGuidance {
  recommended_for: string[];
  escalate_to_frontier_for: string[];
}

export type ModelRung = 'frontier' | 'strong' | 'mid' | 'light' | 'unknown';

export interface ModelClassification {
  schemaVersion: 1;
  command: 'classify';
  offline: true;
  input: string;
  model: string;
  provider: string | null;
  family: string | null;
  provider_family: string | null;
  overlay: string | null;
  overlay_path: string | null;
  rung: ModelRung;
  loadout: string;
  routing: ModelRoutingGuidance;
}

export interface EscalationInput {
  model?: string;
  paths?: readonly string[];
  tags?: readonly string[];
  redMain?: boolean;
  prod?: boolean;
  p0?: boolean;
  ciFailures?: number;
  reviewBounces?: number;
  firstUseFailures?: number;
  ownTokens?: number;
  workingHours?: number;
  greenRepro?: boolean;
  hops?: number;
  capUsd?: number;
  providers?: readonly EscalationProvider[];
  builderProvider?: BuilderProvider;
  evalSubject?: boolean;
}

export interface EscalationDecision {
  tier: EscalationTier;
  trigger: string | null;
  triggers: string[];
  escalate: boolean;
  audit_models: string[];
  audit_model_ids: string[];
  build_model: string | null;
  build_model_id: string | null;
  parallel_slice_model: string | null;
  parallel_slice_model_id: string | null;
  parallel_slice_reasoning: 'xhigh' | null;
  review_model: string | null;
  review_model_id: string | null;
  review_cross_family: boolean;
  cap_usd: number;
  audit_budget_usd: number;
  max_hops: typeof MAX_ESCALATION_HOPS;
  hops: number;
  next_hops: number;
  tag: EscalationTag;
  reason: string;
  provider_mode: EscalationProviderMode;
  providers: EscalationProvider[];
}

export interface EscalationRolePlan {
  provider_mode: EscalationProviderMode;
  providers: EscalationProvider[];
  audit_models: string[];
  audit_model_ids: string[];
  build_model: string;
  build_model_id: string;
  parallel_slice_model: string | null;
  parallel_slice_model_id: string | null;
  parallel_slice_reasoning: 'xhigh' | null;
  review_model: string | null;
  review_model_id: string | null;
  review_cross_family: boolean;
  strict_scope_cap: boolean;
}

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);
const PROVIDER_ALIASES: Readonly<Record<string, EscalationProvider>> = Object.freeze({
  anthropic: 'anthropic',
  claude: 'anthropic',
  openai: 'openai',
  codex: 'openai',
  google: 'google',
  gemini: 'google',
});

const BUILDER_PROVIDER_ALIASES: Readonly<Record<string, BuilderProvider>> = Object.freeze({
  ...PROVIDER_ALIASES,
  particle: 'particle',
  'particle-ai': 'particle',
  deepseek: 'deepseek',
});

const REVIEW_TAGS = new Set([
  'review', 'code-review', 'code_review', 'pr-review', 'pr_review', '/review',
]);

const SUBSYSTEM_CONTAINERS = new Set([
  'src', 'packages', 'apps', 'services', 'crates', 'libs', 'modules', 'internal', 'cmd', 'pkg',
]);

const MISSION_CRITICAL_TAGS = new Set([
  'p0', 'sev0', 'sev1', 's0', 's1', 'mission-critical', 'mission_critical',
  'prod', 'production', 'red-main', 'red_main', 'incident', 'outage', 'hotfix',
  'security', 'auth', 'billing', 'money', 'storage', 'migration', 'migrations', 'critical',
  'escalated:mission-critical',
]);

const HARD_TAGS = new Set([
  'hard', 'complex', 'high-risk', 'high_risk', 'escalated:hard',
]);

const BROKEN_TAGS = new Set([
  'broken', 'stuck', 'escalated:broken',
]);

const DOC_ONLY_PATH = /^(?:docs\/|reports\/|handoffs\/|changelog\.d\/|\.context\/|\.gstack\/(?:tmp|plans|runs|logs|cache|work)\/|readme(?:\.[^/]+)?$|changelog(?:\.[^/]+)?$|contributing(?:\.[^/]+)?$|license(?:\.[^/]+)?$|\.gitignore$|\.editorconfig$)/i;
const DOC_OR_ASSET_EXT = /\.(?:md|mdx|txt|rst|adoc|png|jpe?g|gif|webp|svg|ico|pdf|lock)$/i;
const AGENT_LOADED_MARKDOWN_PATH = /(?:^|\/)(?:SKILL|DRIVER|AGENTS|CLAUDE|CREW|SOUL)\.md$|^(?:captain\/templates|capy\/skill)\/.*\.md$|(?:^|\/)(?:prompts|sections|references)\/.*\.mdx?$/i;
const LOCKFILE_NAME = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|cargo\.lock|poetry\.lock|gemfile\.lock)$/i;
const TEST_OR_FIXTURE_PATH = /(?:^|\/)(?:tests?|__tests__|__snapshots__|fixtures|mocks|e2e)\/|\.(?:test|spec)\.[^/]+$/i;

const AUTH_SECURITY_PATH = /(?:^|\/|[_.-])(?:authn?|authz|oauth\d*|oidc|sso|jwt|saml|rbac|acl|login|logout|signup|passwd|password|credentials?|secrets?|crypto|encrypt|decrypt|hmac|signing|kms|tls|ssl|security|redact(?:ion)?|csrf|cors|csp|xss|sqli|waf|firewall|careful|freeze|sealed(?:[-_]?guard)?|destructive[-_]?guard|policy[-_]?guard|auth[-_]?token|access[-_]?token|refresh[-_]?token|session[-_]?token|contamination|containment|x25519|ed25519|aead|cipher)(?:$|\/|[_.-])/i;

const NON_DATA_SYNC_PATH = /(?:^|\/|[_.-])(?:spawn|exec|fs|read|write|file)[-_]?sync(?:$|\/|[_.-])/i;
const STORAGE_SYNC_MERGE_PATH = /(?:^|\/)\.gstack\/(?:ship-policy|pregate|approval-classes|generated)\.json$|(?:^|\/|[_.-])(?:wal|write[-_]ahead|occ|optimistic[-_]lock|mvcc|storage|sqlite|postgres|pglite|prisma|drizzle|alembic|flyway|liquibase|database|db|persistence|compaction|raft|consensus|replication|sharding|ledger|journal|reconcil(?:e|er|iation)|crdt|pregate|merge[-_](?:gate|queue|train)|ship[-_](?:queue|receipt|release|policy|preflight)|branch[-_]protection|rulesets?|gate[-_]integrity|review[-_]depth|review[-_]policy|leases?|s3)(?:$|\/|[_.-])|(?:^|\/)archives?\/|(?:^|\/)migrations?(?:\/|$)|(?:^|\/)[^/]*(?:migrations?|migrate)[^/]*\.(?:sql|prisma)$|(?:^|\/)schema\.(?:sql|prisma)$|(?:^|\/)(?:sync|data[-_]sync|state[-_]sync|cloud[-_]sync|db[-_]sync|brain[-_]sync|artifact[-_]sync)(?:\/|[-_](?:engine|worker|queue|state|store|client|server|manager|protocol|loop|service|handler)\b|\.[a-z]+$)/i;

const MONEY_BILLING_PATH = /(?:^|\/|[_.-])(?:billing|payments?|stripe|invoices?|invoicing|(?:billing|payment|stripe|cart|order|shop|store)[-_]?checkout|checkout[-_]?(?:session|payment|billing|stripe|flow|api|webhook|handler)|payouts?|refunds?|charges?|subscriptions?|entitlements?|money|currency|tax(?:es)?|treasury|escrow|payroll|wallets?|credit[-_]card|card[-_]payment|ship[-_]budget|spend[-_]cap|budget[-_]cap|spend|budget|pricing|prices|metering)(?:$|\/|[_.-])/i;

const PROD_INFRA_PATH = /(?:^|\/)(?:deploy(?:ment|ments)?|infra(?:structure)?|k8s|kubernetes|helm|terraform|tf|pulumi|ansible|ops|releases?|\.github\/workflows)\/(?:.*(?:\/|[_.-]))?(?:prod(?:uction)?|deploy(?:ment)?|release|rollback)(?:$|\/|[_.-])|(?:^|\/)(?:prod|production)\/|(?:^|\/)(?:dockerfile|docker-compose)\.prod(?:\.ya?ml)?$/i;

function isTruthy(value: string | undefined): boolean {
  return typeof value === 'string' && TRUTHY.has(value.trim().toLowerCase());
}

export function normalizeProviderName(raw: string): EscalationProvider | null {
  return PROVIDER_ALIASES[raw.trim().toLowerCase()] ?? null;
}

export function normalizeBuilderProviderName(raw: string): BuilderProvider | null {
  return BUILDER_PROVIDER_ALIASES[raw.trim().toLowerCase()] ?? null;
}

export function parseProvidersList(raw: string): EscalationProvider[] | null {
  const parts = raw.split(',').map(p => p.trim()).filter(Boolean);
  if (parts.length === 0) return [];
  const seen = new Set<EscalationProvider>();
  for (const part of parts) {
    const normalized = normalizeProviderName(part);
    if (!normalized) return null;
    seen.add(normalized);
  }
  return ESCALATION_PROVIDERS.filter(p => seen.has(p));
}

function hasCustomPartnerAnthropicEndpoint(env: StateRootEnv): boolean {
  const hasAny = (keys: readonly string[]) => keys.some(k => isTruthy(env[k]));
  if (hasAny(['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'])) return true;
  const baseUrl = env.ANTHROPIC_BASE_URL?.trim();
  return Boolean(baseUrl && !/^https:\/\/api\.anthropic\.com\/?$/i.test(baseUrl));
}

function hasCustomOpenAIEndpoint(env: StateRootEnv): boolean {
  const baseUrl = env.OPENAI_BASE_URL?.trim();
  if (baseUrl && !/^https:\/\/api\.openai\.com(?:\/v1)?\/?$/i.test(baseUrl)) return true;
  if (!env.CODEX_HOME?.trim() && !env.HOME?.trim()) return false;
  try {
    return detectCustomProvider('openai', { env, codexSystemConfig: null }).custom;
  } catch {
    return true;
  }
}

function hasCodexAuthFile(env: StateRootEnv): boolean {
  const codexHome = env.CODEX_HOME?.trim() || (env.HOME?.trim() ? path.join(env.HOME.trim(), '.codex') : '');
  if (!codexHome) return false;
  try {
    return fs.statSync(path.join(codexHome, 'auth.json')).isFile();
  } catch {
    return false;
  }
}

export function detectAvailableProviders(env: StateRootEnv = process.env): EscalationProvider[] {
  const explicit = env.GSTACK_PROVIDERS?.trim();
  if (explicit) {
    const parsed = parseProvidersList(explicit);
    if (parsed && parsed.length > 0) return parsed;
  }
  if (isTruthy(env.GSTACK_CAPY)) return ['anthropic', 'openai', 'google'];
  const found: EscalationProvider[] = [];
  const hasAny = (keys: readonly string[]) => keys.some(k => Boolean(env[k]?.trim()));
  const activeHost = env.GSTACK_ACTIVE_HOST?.trim().toLowerCase();
  const customAnthropic = hasCustomPartnerAnthropicEndpoint(env);
  const customOpenAI = hasCustomOpenAIEndpoint(env);
  if (!customAnthropic && (activeHost === 'claude' || hasAny(['ANTHROPIC_API_KEY', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE', 'CLAUDE_CONFIG_DIR']))) {
    found.push('anthropic');
  }
  if (!customOpenAI && (activeHost === 'codex' || hasAny(['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_HOME', 'CODEX_CI', 'CODEX_SANDBOX', 'CODEX_THREAD_ID']) || hasCodexAuthFile(env))) {
    found.push('openai');
  }
  if (hasAny(['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_GENAI_API_KEY', 'VERTEX_API_KEY'])) {
    found.push('google');
  }
  if (found.length === 0 && (customAnthropic || customOpenAI)) return [];
  return found.length > 0 ? found : ['anthropic', 'openai'];
}

export function isEvalSubjectImmune(input: Pick<EscalationInput, 'evalSubject'>, env: StateRootEnv = process.env): boolean {
  if (input.evalSubject === true) return true;
  if (isTruthy(env.GSTACK_EVAL_SUBJECT)) return true;
  if (Boolean(env.EVALS_RUN_ID?.trim())) return true;
  if (Boolean(env.GSTACK_EVAL_DIR?.trim())) return true;
  return false;
}

function qualifiedId(family: 'fable' | 'astra' | 'neon' | 'carbon'): string {
  const entry = escalationCatalogEntry(family);
  return `${entry.provider}/${entry.modelId}`;
}

export function selectEscalationModels(
  providersInput: readonly EscalationProvider[],
  builderProvider?: BuilderProvider,
): EscalationRolePlan {
  const providers = ESCALATION_PROVIDERS.filter(p => providersInput.includes(p));
  const effective: EscalationProvider[] = providers.length > 0 ? providers : ['anthropic', 'openai'];
  const hasAnthropic = effective.includes('anthropic');
  const hasOpenAI = effective.includes('openai');
  const hasGoogle = effective.includes('google');

  const fable = escalationCatalogEntry('fable');
  const astra = escalationCatalogEntry('astra');
  const neon = escalationCatalogEntry('neon');
  const carbon = escalationCatalogEntry('carbon');

  const pickCrossFamily = (
    escalatedBuilder: EscalationProvider,
    originalBuilder?: BuilderProvider,
  ): { entry: typeof fable | typeof astra | typeof carbon | null; cross: boolean } => {
    const excluded = new Set<BuilderProvider>([escalatedBuilder]);
    if (originalBuilder) excluded.add(originalBuilder);
    if (!excluded.has('openai') && hasOpenAI) return { entry: astra, cross: true };
    if (!excluded.has('anthropic') && hasAnthropic) return { entry: fable, cross: true };
    if (!excluded.has('google') && hasGoogle) return { entry: carbon, cross: true };
    if (escalatedBuilder !== 'openai' && hasOpenAI) return { entry: astra, cross: true };
    if (escalatedBuilder !== 'anthropic' && hasAnthropic) return { entry: fable, cross: true };
    if (escalatedBuilder !== 'google' && originalBuilder !== 'google' && hasGoogle) return { entry: carbon, cross: true };
    if (hasAnthropic) return { entry: fable, cross: false };
    if (hasOpenAI) return { entry: astra, cross: false };
    return { entry: null, cross: false };
  };

  let mode: EscalationProviderMode;
  let auditEntries: Array<typeof fable | typeof astra | typeof carbon>;
  let buildEntry: typeof fable | typeof astra | typeof neon;
  let sliceEntry: typeof neon | null = null;
  let strictScopeCap = false;

  if (hasAnthropic && hasOpenAI && hasGoogle) {
    mode = 'multi_provider';
    auditEntries = [fable, astra, carbon];
    buildEntry = fable;
    sliceEntry = neon;
  } else if (hasAnthropic && hasOpenAI) {
    mode = 'claude_codex';
    auditEntries = [fable, astra];
    buildEntry = fable;
  } else if (hasAnthropic && hasGoogle) {
    mode = 'anthropic_google';
    auditEntries = [fable, carbon];
    buildEntry = fable;
    sliceEntry = neon;
  } else if (hasOpenAI && hasGoogle) {
    mode = 'openai_google';
    auditEntries = [astra, carbon];
    buildEntry = astra;
    sliceEntry = neon;
  } else if (hasAnthropic) {
    mode = 'claude_only';
    auditEntries = [fable];
    buildEntry = fable;
    strictScopeCap = true;
  } else if (hasOpenAI) {
    mode = 'codex_only';
    auditEntries = [astra];
    buildEntry = astra;
  } else {
    mode = 'google_only';
    auditEntries = [carbon];
    buildEntry = neon;
    sliceEntry = neon;
  }

  const review = pickCrossFamily(buildEntry.provider, builderProvider);
  const plan: EscalationRolePlan = {
    provider_mode: mode,
    providers: effective,
    audit_models: auditEntries.map(e => e.modelId),
    audit_model_ids: auditEntries.map(e => `${e.provider}/${e.modelId}`),
    build_model: buildEntry.modelId,
    build_model_id: `${buildEntry.provider}/${buildEntry.modelId}`,
    parallel_slice_model: sliceEntry ? sliceEntry.modelId : null,
    parallel_slice_model_id: sliceEntry ? qualifiedId('neon') : null,
    parallel_slice_reasoning: sliceEntry ? 'xhigh' : null,
    review_model: review.entry ? review.entry.modelId : null,
    review_model_id: review.entry ? `${review.entry.provider}/${review.entry.modelId}` : null,
    review_cross_family: review.cross,
    strict_scope_cap: strictScopeCap,
  };

  if (isReadOnlyAuditOnlyModel(plan.build_model) || (plan.parallel_slice_model !== null && isReadOnlyAuditOnlyModel(plan.parallel_slice_model))) {
    throw new Error(`invariant violation: ${carbon.modelId} is restricted to read-only audits`);
  }
  if (plan.review_cross_family && plan.review_model_id?.startsWith(`${buildEntry.provider}/`)) {
    throw new Error(`invariant violation: cross-family review_model ${plan.review_model_id} collides with build_model ${plan.build_model_id}`);
  }
  if (builderProvider === 'google' && plan.review_model_id?.startsWith('google/')) {
    throw new Error(`invariant violation: google review_model ${plan.review_model_id} cannot review a google builder`);
  }
  return plan;
}

function normalizePath(raw: string): string {
  return raw.trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function isProductionCodePath(normalized: string): boolean {
  if (!normalized) return false;
  if (DOC_ONLY_PATH.test(normalized)) return false;
  if (LOCKFILE_NAME.test(normalized)) return false;
  if (TEST_OR_FIXTURE_PATH.test(normalized)) return false;
  if (AGENT_LOADED_MARKDOWN_PATH.test(normalized)) return true;
  if (DOC_OR_ASSET_EXT.test(normalized)) return false;
  return true;
}

function subsystemKey(normalized: string): string {
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length <= 1) return '(root)';
  if (SUBSYSTEM_CONTAINERS.has(parts[0].toLowerCase()) && parts.length >= 3) {
    return `${parts[0]}/${parts[1]}`.toLowerCase();
  }
  return parts[0].toLowerCase();
}

interface TriggerMatch {
  tier: 'tier1_preflight' | 'tier2_midflight';
  severity: 'mission-critical' | 'broken' | 'hard';
  name: string;
}

function collectTriggers(input: EscalationInput, isParticleBuilder: boolean): TriggerMatch[] {
  const matches: TriggerMatch[] = [];
  const seen = new Set<string>();
  const add = (tier: TriggerMatch['tier'], severity: TriggerMatch['severity'], name: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    matches.push({ tier, severity, name });
  };

  if ((input.ciFailures ?? 0) >= CONSECUTIVE_FAILURE_THRESHOLD) {
    add('tier2_midflight', 'broken', 'ci_test_failures');
  }
  if ((input.reviewBounces ?? 0) >= CONSECUTIVE_FAILURE_THRESHOLD) {
    add('tier2_midflight', 'broken', 'review_bounces');
  }
  if ((input.firstUseFailures ?? 0) >= CONSECUTIVE_FAILURE_THRESHOLD) {
    add('tier2_midflight', 'broken', 'first_use_failures');
  }
  if (!input.greenRepro) {
    if ((input.ownTokens ?? 0) >= TOKEN_STALL_THRESHOLD) {
      add('tier2_midflight', 'broken', 'token_stall');
    }
    if ((input.workingHours ?? 0) > RUNTIME_STALL_HOURS_THRESHOLD) {
      add('tier2_midflight', 'broken', 'runtime_stall');
    }
  }

  if (input.redMain || input.prod || input.p0) {
    add('tier1_preflight', 'mission-critical', 'risk_surface:prod_p0_red_main');
  }

  let hasReviewTag = false;
  for (const rawTag of input.tags ?? []) {
    const tag = rawTag.trim().toLowerCase();
    if (!tag) continue;
    if (MISSION_CRITICAL_TAGS.has(tag)) {
      add('tier1_preflight', 'mission-critical', `explicit_tag:${tag}`);
    } else if (BROKEN_TAGS.has(tag)) {
      add('tier2_midflight', 'broken', `explicit_tag:${tag}`);
    } else if (HARD_TAGS.has(tag)) {
      add('tier1_preflight', 'hard', `explicit_tag:${tag}`);
    } else if (REVIEW_TAGS.has(tag)) {
      hasReviewTag = true;
    }
  }

  const hasPathEvidence = input.paths !== undefined;
  const normalizedPaths = [...new Set((input.paths ?? []).map(normalizePath).filter(Boolean))];
  const codePaths = normalizedPaths.filter(isProductionCodePath);

  if (isParticleBuilder && hasReviewTag && (!hasPathEvidence || codePaths.length >= 2)) {
    add('tier1_preflight', 'hard', 'split_routing:multi_file_code_review');
  }

  for (const file of codePaths) {
    const tokenized = file.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
    if (AUTH_SECURITY_PATH.test(tokenized)) {
      add('tier1_preflight', 'mission-critical', 'risk_surface:auth_security');
    }
    if (!NON_DATA_SYNC_PATH.test(tokenized) && STORAGE_SYNC_MERGE_PATH.test(tokenized)) {
      add('tier1_preflight', 'mission-critical', 'risk_surface:storage_sync_merge_gate');
    }
    if (MONEY_BILLING_PATH.test(tokenized)) {
      add('tier1_preflight', 'mission-critical', 'risk_surface:money_billing');
    }
    if (PROD_INFRA_PATH.test(tokenized)) {
      add('tier1_preflight', 'mission-critical', 'risk_surface:prod_p0_red_main');
    }
  }

  if (codePaths.length > CROSS_SYSTEM_FILE_THRESHOLD) {
    const subsystems = new Set(codePaths.map(subsystemKey));
    if (subsystems.size >= 2) {
      add('tier1_preflight', 'hard', 'cross_system_refactor');
    }
  }

  return matches;
}

function defaultCapUsd(tag: Exclude<EscalationTag, null>, strictScopeCap: boolean): number {
  if (strictScopeCap) return tag === 'escalated:hard' ? 25 : 50;
  if (tag === 'escalated:mission-critical') return 100;
  if (tag === 'escalated:broken') return 75;
  return 50;
}

function clampCapUsd(capUsd: number): number {
  const floored = Math.floor(capUsd * 100) / 100;
  return Math.min(ESCALATION_CAP_MAX_USD, Math.max(ESCALATION_CAP_MIN_USD, floored));
}

function inferProviderFromModel(rawModel: string | undefined): BuilderProvider | undefined {
  const cleaned = rawModel?.trim().toLowerCase().replace(/\[[^\]]*\]$/, '').trim();
  if (!cleaned) return undefined;
  if (PARTICLE_MODEL_RE.test(cleaned)) return 'particle';
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length >= 2) {
    const prefix = parts[0] === 'openrouter' && parts.length >= 3 ? parts[1] : parts[0];
    const normalized = normalizeBuilderProviderName(prefix);
    if (normalized) return normalized;
  }
  const bare = parts.length > 0 ? parts[parts.length - 1] : cleaned;
  const familyEntry = MODEL_FAMILIES.find(f => f.family === bare || f.model === bare);
  if (familyEntry) {
    const normalized = normalizeBuilderProviderName(familyEntry.provider);
    if (normalized) return normalized;
  }
  const byModelName = authorProviderFamily(null, bare);
  if (byModelName) {
    const normalized = normalizeBuilderProviderName(byModelName);
    if (normalized) return normalized;
  }
  const direct = normalizeBuilderProviderName(cleaned);
  if (direct) return direct;
  return undefined;
}

function isParticleModelId(rawModel: string | undefined): boolean {
  const cleaned = rawModel?.trim().toLowerCase().replace(/\[[^\]]*\]$/, '').trim();
  return Boolean(cleaned && PARTICLE_MODEL_RE.test(cleaned));
}

function isParticleBuilderModel(input: EscalationInput, env: StateRootEnv): boolean {
  if (input.model !== undefined) return isParticleModelId(input.model);
  if (input.builderProvider === 'particle') return true;
  if (input.builderProvider !== undefined && input.builderProvider !== 'deepseek') return false;
  return isParticleModelId(env.GSTACK_MODEL);
}

function inferBuilderProvider(input: EscalationInput, env: StateRootEnv): BuilderProvider | undefined {
  if (input.builderProvider) return input.builderProvider;
  const fromModel = inferProviderFromModel(input.model ?? env.GSTACK_MODEL);
  if (fromModel) return fromModel;
  const host = env.GSTACK_ACTIVE_HOST?.trim().toLowerCase();
  if (host === 'codex') return 'openai';
  return undefined;
}

function noEscalation(reason: string, hops: number, plan: EscalationRolePlan): EscalationDecision {
  return {
    tier: 'none',
    trigger: null,
    triggers: [],
    escalate: false,
    audit_models: [],
    audit_model_ids: [],
    build_model: null,
    build_model_id: null,
    parallel_slice_model: null,
    parallel_slice_model_id: null,
    parallel_slice_reasoning: null,
    review_model: null,
    review_model_id: null,
    review_cross_family: false,
    cap_usd: 0,
    audit_budget_usd: 0,
    max_hops: MAX_ESCALATION_HOPS,
    hops,
    next_hops: hops,
    tag: null,
    reason,
    provider_mode: plan.provider_mode,
    providers: plan.providers,
  };
}

export function classifyEscalation(
  input: EscalationInput,
  opts: { env?: StateRootEnv; platform?: NodeJS.Platform; config?: ModelPolicyConfig } = {},
): EscalationDecision {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const hops = Math.max(0, Math.floor(input.hops ?? 0));
  const explicitProviders = input.providers && input.providers.length > 0 ? [...input.providers] : null;
  const detectedProviders = explicitProviders ?? detectAvailableProviders(env);
  const builderProvider = inferBuilderProvider(input, env);
  const rolePlan = selectEscalationModels(detectedProviders, builderProvider);

  if (isEvalSubjectImmune(input, env)) {
    return noEscalation('eval_subject_immune', hops, rolePlan);
  }

  const autoEscalate = resolveAutoEscalate({ env, platform, config: opts.config });
  if (autoEscalate.value === 'off') {
    return noEscalation('auto_escalate_disabled', hops, rolePlan);
  }

  if (!explicitProviders && detectedProviders.length === 0) {
    return noEscalation('custom_provider_endpoint', hops, rolePlan);
  }

  if (hops >= MAX_ESCALATION_HOPS) {
    return noEscalation('max_hops_reached', hops, rolePlan);
  }

  const hasInputs = Boolean(
    (input.paths && input.paths.some(p => p.trim().length > 0))
    || (input.tags && input.tags.some(t => t.trim().length > 0))
    || input.redMain
    || input.prod
    || input.p0
    || (input.ciFailures ?? 0) > 0
    || (input.reviewBounces ?? 0) > 0
    || (input.firstUseFailures ?? 0) > 0
    || (input.ownTokens ?? 0) > 0
    || (input.workingHours ?? 0) > 0
    || input.greenRepro !== undefined,
  );
  if (!hasInputs) {
    return noEscalation('no_inputs', hops, rolePlan);
  }

  const matches = collectTriggers(input, isParticleBuilderModel(input, env));
  if (matches.length === 0) {
    return noEscalation('no_escalation_trigger', hops, rolePlan);
  }

  const hasTier2 = matches.some(m => m.tier === 'tier2_midflight');
  const tier: EscalationTier = hasTier2 ? 'tier2_midflight' : 'tier1_preflight';
  const hasMissionCritical = matches.some(m => m.severity === 'mission-critical');
  const hasBroken = matches.some(m => m.severity === 'broken');
  const tag: Exclude<EscalationTag, null> = hasMissionCritical
    ? 'escalated:mission-critical'
    : hasBroken
      ? 'escalated:broken'
      : 'escalated:hard';

  const primary = matches.find(m => m.tier === tier) ?? matches[0];
  const triggers = matches.map(m => m.name);
  const capUsd = input.capUsd !== undefined
    ? clampCapUsd(input.capUsd)
    : defaultCapUsd(tag, rolePlan.strict_scope_cap);

  return {
    tier,
    trigger: primary.name,
    triggers,
    escalate: true,
    audit_models: rolePlan.audit_models,
    audit_model_ids: rolePlan.audit_model_ids,
    build_model: rolePlan.build_model,
    build_model_id: rolePlan.build_model_id,
    parallel_slice_model: rolePlan.parallel_slice_model,
    parallel_slice_model_id: rolePlan.parallel_slice_model_id,
    parallel_slice_reasoning: rolePlan.parallel_slice_reasoning,
    review_model: rolePlan.review_model,
    review_model_id: rolePlan.review_model_id,
    review_cross_family: rolePlan.review_cross_family,
    cap_usd: capUsd,
    audit_budget_usd: ESCALATION_AUDIT_BUDGET_USD,
    max_hops: MAX_ESCALATION_HOPS,
    hops,
    next_hops: Math.min(MAX_ESCALATION_HOPS, hops + 1),
    tag,
    reason: `${tier}:${primary.name}`,
    provider_mode: rolePlan.provider_mode,
    providers: rolePlan.providers,
  };
}

function readOnlyGit(cwd: string, args: string[]) {
  return spawnSync('git', ['--no-optional-locks', ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
}

function readWorkingTreePaths(cwd: string): string[] {
  const status = readOnlyGit(cwd, ['status', '--porcelain=v1', '-uall', '-z']);
  if (status.status !== 0) {
    throw new Error((status.stderr || 'git status failed').trim());
  }
  const entries = (status.stdout ?? '').split('\0');
  const paths: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    paths.push(entry.slice(3));
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const original = entries[i + 1];
      if (original) paths.push(original);
      i++;
    }
  }
  return paths;
}

export function readGitDiffPaths(cwd: string, base?: string): string[] {
  const working = readWorkingTreePaths(cwd);
  if (!base) return working;
  if (base.startsWith('-')) {
    throw new Error(`invalid --base ref '${base}': base ref must not start with '-'`);
  }
  const committed = readOnlyGit(cwd, ['diff', '--name-only', '--no-renames', '-z', '--end-of-options', `${base}...HEAD`]);
  if (committed.status !== 0) {
    throw new Error((committed.stderr || `git diff ${base}...HEAD failed (missing merge base or ref '${base}')`).trim());
  }
  const basePaths = (committed.stdout ?? '').split('\0').filter(Boolean);
  return [...new Set([...basePaths, ...working])];
}

function asStringList(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value) && value.every(v => typeof v === 'string')) return value;
  throw new Error('expected an array of strings');
}

function asNumber(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  throw new Error(`${field} must be a non-negative number`);
}

function asBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  throw new Error(`${field} must be a boolean`);
}

export function parseEscalationJson(raw: string): EscalationInput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`invalid JSON input: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON input must be an object');
  }
  const obj = parsed as Record<string, unknown>;
  const paths = asStringList(obj.paths ?? obj.files ?? obj.changedPaths ?? obj.changed_paths);
  const tags = asStringList(obj.tags ?? obj.labels);
  const providersRaw = obj.providers;
  let providers: EscalationProvider[] | undefined;
  if (providersRaw !== undefined) {
    const list = typeof providersRaw === 'string'
      ? parseProvidersList(providersRaw)
      : Array.isArray(providersRaw) && providersRaw.every(v => typeof v === 'string')
        ? parseProvidersList(providersRaw.join(','))
        : null;
    if (!list) throw new Error('providers must be anthropic, openai, or google');
    providers = list;
  }

  const tokensM = asNumber(obj.tokensM ?? obj.tokens_m, 'tokens_m');
  const ownTokensRaw = asNumber(obj.ownTokens ?? obj.own_tokens ?? obj.tokens, 'own_tokens');
  const ownTokens = ownTokensRaw ?? (tokensM !== undefined ? tokensM * 1_000_000 : undefined);

  const minutes = asNumber(obj.elapsedMinutes ?? obj.elapsed_minutes, 'elapsed_minutes');
  const hoursRaw = asNumber(obj.workingHours ?? obj.working_hours ?? obj.elapsedHours ?? obj.elapsed_hours, 'working_hours');
  const workingHours = hoursRaw ?? (minutes !== undefined ? minutes / 60 : undefined);

  const capUsd = asNumber(obj.capUsd ?? obj.cap_usd, 'cap_usd');
  if (capUsd !== undefined && (capUsd < ESCALATION_CAP_MIN_USD || capUsd > ESCALATION_CAP_MAX_USD)) {
    throw new Error(`cap_usd must be between ${ESCALATION_CAP_MIN_USD} and ${ESCALATION_CAP_MAX_USD}`);
  }
  let model: string | undefined;
  if (obj.model !== undefined) {
    if (typeof obj.model !== 'string' || !obj.model.trim()) throw new Error('model must be a non-empty string');
    model = obj.model.trim();
  }

  let builderProvider: BuilderProvider | undefined;
  const bpRaw = obj.builderProvider ?? obj.builder_provider;
  if (bpRaw !== undefined) {
    const norm = typeof bpRaw === 'string' ? normalizeBuilderProviderName(bpRaw) : null;
    if (!norm) throw new Error('builder_provider must be anthropic, openai, google, particle, or deepseek');
    builderProvider = norm;
  }

  return {
    model,
    paths,
    tags,
    redMain: asBoolean(obj.redMain ?? obj.red_main, 'red_main'),
    prod: asBoolean(obj.prod, 'prod'),
    p0: asBoolean(obj.p0, 'p0'),
    ciFailures: asNumber(obj.ciFailures ?? obj.ci_failures ?? obj.testFailures ?? obj.test_failures ?? obj.fixFailures ?? obj.fix_failures, 'ci_failures'),
    reviewBounces: asNumber(obj.reviewBounces ?? obj.review_bounces, 'review_bounces'),
    firstUseFailures: asNumber(obj.firstUseFailures ?? obj.first_use_failures, 'first_use_failures'),
    ownTokens,
    workingHours,
    greenRepro: asBoolean(obj.greenRepro ?? obj.green_repro, 'green_repro'),
    hops: asNumber(obj.hops ?? obj.escalationHops ?? obj.escalation_hops, 'hops'),
    capUsd,
    providers,
    builderProvider,
    evalSubject: asBoolean(obj.evalSubject ?? obj.eval_subject, 'eval_subject'),
  };
}

interface LoadoutsSubset {
  aliases?: Record<string, ModelRung>;
  rungs?: Partial<Record<Exclude<ModelRung, 'unknown'>, string[]>>;
  models?: Record<string, string>;
  default?: Partial<Record<ModelRung, string>>;
}

function readOverlayNames(root: string): Set<string> {
  const dir = path.join(root, 'model-overlays');
  try {
    return new Set(fs.readdirSync(dir).filter(f => f.endsWith('.md')).map(f => f.slice(0, -3)));
  } catch {
    return new Set();
  }
}

function overlayProviderFamily(overlay: string): string {
  if (overlay === 'particle') return 'deepseek';
  if (overlay === 'gemini') return 'google';
  if (overlay.startsWith('gpt') || overlay === 'o-series') return 'openai';
  return 'anthropic';
}

function resolveOverlayName(cleaned: string, model: string, explicitProvider: string | null, overlays: ReadonlySet<string>): string | null {
  if (PARTICLE_MODEL_RE.test(cleaned)) return 'particle';
  const explicitFamily = explicitProvider && explicitProvider !== 'openrouter'
    ? authorProviderFamily(explicitProvider, null)
    : null;

  let candidate: string | null = null;
  if (overlays.has(model)) {
    candidate = model;
  } else if (/^gpt-6(?:\.\d+)?-astra(?:-|$)/.test(model)) {
    candidate = [...overlays].find(name => name.endsWith('-astra')) ?? 'gpt';
  } else if (/^gpt-5\.4(?:-|$)/.test(model)) {
    candidate = 'gpt-5.4';
  } else if (/^gpt(?:-|$)/.test(model)) {
    candidate = 'gpt';
  } else if (/^o[0-9]+(?:-|$)/.test(model)) {
    candidate = 'o-series';
  } else {
    const pinnedClaude = /^claude-(opus-\d+-\d+|sonnet-\d+)(?:-\d{8}|-latest)?$/.exec(model);
    if (pinnedClaude && overlays.has(pinnedClaude[1])) {
      candidate = pinnedClaude[1];
    } else {
      const fableClaude = /^claude-(fable-\d+)(?:-|$)/.exec(model);
      if (fableClaude && overlays.has(fableClaude[1])) {
        candidate = fableClaude[1];
      } else if (/^claude(?:-|$)/.test(model)) {
        candidate = 'claude';
      } else if (/^gemini(?:-|$)/.test(model)) {
        candidate = 'gemini';
      } else if (PARTICLE_MODEL_RE.test(model)) {
        candidate = 'particle';
      }
    }
  }

  if (!candidate) return null;
  if (candidate === 'particle' && !PARTICLE_MODEL_RE.test(cleaned)) return null;
  if (explicitFamily && explicitFamily !== overlayProviderFamily(candidate)) return null;
  return candidate;
}

function classifyLoadoutAndRung(model: string, root: string): { rung: ModelRung; loadout: string } {
  let manifest: LoadoutsSubset | null = null;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(root, 'modules', 'loadouts.json'), 'utf8')) as LoadoutsSubset;
  } catch {
    return { rung: 'unknown', loadout: 'lean' };
  }
  let rung: ModelRung = 'unknown';
  if (manifest.aliases && Object.hasOwn(manifest.aliases, model)) {
    rung = manifest.aliases[model];
  } else {
    for (const candidate of ['frontier', 'strong', 'mid', 'light'] as const) {
      const patterns = manifest.rungs?.[candidate] ?? [];
      if (patterns.some(p => (p.endsWith('*') ? model.startsWith(p.slice(0, -1)) : model === p))) {
        rung = candidate;
        break;
      }
    }
  }
  const modelKey = Object.keys(manifest.models ?? {}).find(
    k => model === k || (model.startsWith(`${k}-`) && /^(\d{8}|latest)$/.test(model.slice(k.length + 1))),
  );
  const loadout = (modelKey ? manifest.models?.[modelKey] : undefined)
    ?? manifest.default?.[rung]
    ?? manifest.default?.unknown
    ?? 'lean';
  return { rung, loadout };
}

export function classifyModel(rawInput: string, opts: { root?: string } = {}): ModelClassification {
  const root = opts.root ?? REPO_ROOT;
  const input = rawInput.trim();
  const cleaned = input.toLowerCase().replace(/\[[^\]]*\]$/, '').trim();
  const segments = cleaned.split('/').filter(Boolean);

  let explicitProvider: string | null = null;
  let model = cleaned;
  let providerMismatch = false;
  let matchedFamily = MODEL_FAMILIES.find(f => f.family === cleaned || f.model === cleaned);

  if (segments.length === 1) {
    if (matchedFamily) {
      model = matchedFamily.model;
    }
  } else if (segments.length >= 2) {
    const rawModel = segments[segments.length - 1];
    const prev = segments[segments.length - 2];
    const byAlias = MODEL_FAMILIES.find(f => f.family === rawModel && f.provider === prev);
    const byModel = MODEL_FAMILIES.find(f => f.model === rawModel);
    let candidateFamily = byAlias ?? byModel;
    if (candidateFamily && prev !== 'openrouter') {
      const explicitLab = authorProviderFamily(prev, null);
      const candidateLab = authorProviderFamily(candidateFamily.provider, candidateFamily.model);
      const particlePrefixMismatch = candidateFamily.family === 'particle' && prev !== 'particle' && prev !== 'particle-ai';
      if (particlePrefixMismatch || (explicitLab && candidateLab && explicitLab !== candidateLab)) {
        candidateFamily = undefined;
        providerMismatch = true;
      }
    }
    matchedFamily = candidateFamily;
    model = byAlias ? byAlias.model : rawModel;
    explicitProvider = prev === 'openrouter' ? (matchedFamily?.provider ?? null) : prev;
  }

  const overlays = readOverlayNames(root);
  const overlay = providerMismatch ? null : resolveOverlayName(cleaned, model, explicitProvider, overlays);

  const family = matchedFamily?.family ?? (overlay === 'particle' ? 'particle' : null);
  const provider = explicitProvider ?? matchedFamily?.provider ?? (overlay === 'particle' ? 'particle' : null);
  const providerFamily = authorProviderFamily(provider, providerMismatch ? null : model);
  const overlayPath = overlay && overlays.has(overlay) ? `model-overlays/${overlay}.md` : null;
  const { rung, loadout } = providerMismatch ? { rung: 'unknown' as ModelRung, loadout: 'lean' } : classifyLoadoutAndRung(model, root);

  let routing: ModelRoutingGuidance;
  if (matchedFamily?.readOnlyAuditOnly) {
    routing = { recommended_for: ['read_only_audit'], escalate_to_frontier_for: [] };
  } else if (overlay === 'particle' || family === 'particle') {
    routing = {
      recommended_for: ['bounded_bug_fix', 'structural_refactor', 'rfc_ambiguity_check'],
      escalate_to_frontier_for: ['multi_file_code_review'],
    };
  } else if (rung === 'frontier' || rung === 'strong' || family === 'neon') {
    routing = { recommended_for: ['general_engineering', 'multi_file_code_review'], escalate_to_frontier_for: [] };
  } else if (rung === 'mid' || rung === 'light') {
    routing = { recommended_for: ['bounded_tasks'], escalate_to_frontier_for: ['multi_file_code_review'] };
  } else {
    routing = { recommended_for: [], escalate_to_frontier_for: [] };
  }

  return {
    schemaVersion: 1,
    command: 'classify',
    offline: true,
    input,
    model,
    provider,
    family,
    provider_family: providerFamily,
    overlay,
    overlay_path: overlayPath,
    rung,
    loadout,
    routing,
  };
}

export function readInputText(filePath: string): string {
  return filePath === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(filePath, 'utf8');
}
