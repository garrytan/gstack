import * as fs from 'node:fs';
import * as path from 'node:path';
import { readConfigKeyWithRoot, resolveStateRoot, type StateRootEnv } from './state-root';
import { MODEL_FAMILIES, PARTICLE_MODEL_RE, newestModel } from './model-families';

/**
 * The agent role: the model a user wants gstack's working agents (lanes,
 * subagents, reviewers) to run on. It is a preference the user sets, never a
 * policy gstack ships, and it is read apart from the strict model policy so a
 * bad value here never stops plan-review, implementation or eval-arms picks.
 * Precedence: a one-job request, then agent_model in config.yaml (this
 * machine), then agent_model in the file GSTACK_PREFERENCES_FILE names (the
 * Capy skill folder's preferences.yaml, kept across machines), then host.
 */

export const AGENT_MODEL_KEY = 'agent_model' as const;
export const UX_DESIGN_MODEL_KEY = 'ux_design_model' as const;
export type PreferenceModelKey = typeof AGENT_MODEL_KEY | typeof UX_DESIGN_MODEL_KEY;
export const PREFERENCES_FILE_MAX_BYTES = 4096;
/** Other keys gstack reads from the preferences file: bin/gstack-telemetry-tier reads the telemetry ones. */
const OTHER_PREFERENCE_KEYS = new Set(['telemetry_capy', 'telemetry_capy_source']);
const KNOWN_PREFERENCE_KEYS = new Set<string>([AGENT_MODEL_KEY, UX_DESIGN_MODEL_KEY, ...OTHER_PREFERENCE_KEYS]);
const DOCS = 'https://github.com/garrytan/gstack/blob/main/docs/model-policy.md#your-model-preference';

/** Family names a preference may use: lib/model-families.ts, the table gstack's tier catalog also reads. */
export { MODEL_FAMILIES };

export const AGENT_MODEL_EXEMPTIONS = Object.freeze([
  'a cross-family outside voice (gstack-models resolve --role plan-review)',
  'a model under test in an eval (gstack-models resolve --role eval-arms, /eval-plan arms)',
]);

export const UX_DESIGN_SCOPE = Object.freeze({
  strictlyFor: 'UX, UI, and design views/components (plus bounded hard/security escalation legs)',
  keepOnAgentModel: 'backend, infrastructure, OAuth, stream proxies, VPNs, computer vision/data pipelines, push notifications, tests, and plumbing',
});

const PROVIDER_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,199}$/;

export type AgentModelSourceKind = 'request' | 'config' | 'preferences' | 'default';
export type UxDesignModelSourceKind = AgentModelSourceKind | 'agent_fallback';
export type FrontierReviewFamily = 'anthropic' | 'openai' | 'google';

export interface CrossFamilyReviewGuidance {
  /** Provider family of the authoring model that cross-family reviewers must not share; null when host-controlled. */
  excludedFamily: string | null;
  /** Frontier provider families eligible to review this authoring model (never includes excludedFamily). */
  allowedFamilies: FrontierReviewFamily[];
  /** Recommended cross-family reviewer model IDs in preference order (empty when host-controlled). */
  recommended: string[];
  /** Primary recommended cross-family reviewer model ID, or null when host-controlled. */
  primary: string | null;
}

export interface AgentModelSelection {
  role: 'agent';
  status: 'selected' | 'host';
  provider: string | null;
  model: string | null;
  /** Provider-qualified id, the form a Capy model field takes; null in host mode (omit the model field). */
  id: string | null;
  family: string | null;
  value: string;
  source: { kind: AgentModelSourceKind; path: string | null };
  sources: { config: string | null; configPath: string | null; preferences: string | null; preferencesPath: string | null };
  warnings: string[];
  exemptions: readonly string[];
}

export interface UxDesignModelSelection {
  role: 'ux_design';
  status: 'selected' | 'host';
  provider: string | null;
  model: string | null;
  /** Provider-qualified id, the form a Capy model field takes; null in host mode (omit the model field). */
  id: string | null;
  family: string | null;
  value: string;
  /** True when ux_design_model was unset and resolution fell back to agent_model (or host default). */
  fallbackToAgent: boolean;
  source: { kind: UxDesignModelSourceKind; path: string | null; agentSource?: AgentModelSourceKind };
  sources: {
    config: string | null;
    configPath: string | null;
    preferences: string | null;
    preferencesPath: string | null;
    agentFallback: string | null;
  };
  crossFamilyReview: CrossFamilyReviewGuidance;
  scope: { readonly strictlyFor: string; readonly keepOnAgentModel: string };
  warnings: string[];
  exemptions: readonly string[];
}

export class AgentModelError extends Error {
  readonly reason: 'invalid_agent_model' | 'invalid_ux_design_model';
  readonly key: PreferenceModelKey;
  constructor(
    readonly problem: string,
    readonly cause: string,
    readonly repair: string[],
    key: PreferenceModelKey = AGENT_MODEL_KEY,
  ) {
    super(problem);
    this.key = key;
    this.reason = key === UX_DESIGN_MODEL_KEY ? 'invalid_ux_design_model' : 'invalid_agent_model';
  }
  toJSON() {
    return { reason: this.reason, problem: this.problem, cause: this.cause, key: this.key, repair: this.repair, docs: DOCS };
  }
}

function printable(value: string): string {
  return value.replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ');
}

function sanitize(value: string): string {
  return printable(value).slice(0, 200);
}

type Parsed = { kind: 'host' } | { kind: 'model'; provider: string; model: string; family: string | null };

const AUDIT_ONLY_FAMILIES = MODEL_FAMILIES.filter(f => f.readOnlyAuditOnly);
const AGENT_MODEL_FAMILY_NAMES = MODEL_FAMILIES.filter(f => !f.readOnlyAuditOnly).map(f => f.family);

function isAuditOnlyAgentValue(raw: string): boolean {
  const lower = raw.trim().toLowerCase();
  const slash = lower.indexOf('/');
  const modelPart = slash >= 0 ? lower.slice(slash + 1) : '';
  return AUDIT_ONLY_FAMILIES.some(f => f.family === lower
    || (modelPart !== '' && new RegExp(`(?:^|[.:_-])${f.model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[._:@+-])`).test(modelPart)));
}

/** host | a family name | <provider>/<model>. Syntax only; bin/gstack-config holds the same grammar. */
export function parseAgentModel(raw: string): Parsed | null {
  const value = raw.trim();
  if (value.toLowerCase() === 'host') return { kind: 'host' };
  if (isAuditOnlyAgentValue(value)) return null;
  const family = MODEL_FAMILIES.find(f => f.family === value.toLowerCase());
  if (family) return { kind: 'model', provider: family.provider, model: family.model, family: family.family };
  const slash = value.indexOf('/');
  if (slash < 0) return null;
  const provider = value.slice(0, slash);
  const model = value.slice(slash + 1);
  if (!PROVIDER_PATTERN.test(provider) || !MODEL_PATTERN.test(model)) return null;
  return { kind: 'model', provider, model, family: null };
}

const FRONTIER_REVIEW_MODELS: Readonly<Record<FrontierReviewFamily, string>> = Object.freeze({
  anthropic: `anthropic/${newestModel('opus')}`,
  openai: `openai/${newestModel('astra')}`,
  google: `google/${newestModel('neon')}`,
});

const KNOWN_LAB_FAMILIES = new Set([
  'anthropic', 'openai', 'google', 'xai', 'deepseek', 'qwen', 'zai', 'moonshot', 'meta', 'mistral', 'minimax',
]);

const PROVIDER_FAMILY_ALIASES: ReadonlyMap<string, string> = new Map([
  ['gemini', 'google'],
  ['x-ai', 'xai'],
  ['z-ai', 'zai'],
  ['particle-ai', 'deepseek'],
  ['particle', 'deepseek'],
  ['moonshotai', 'moonshot'],
  ['meta-llama', 'meta'],
  ['mistralai', 'mistral'],
  ['alibaba', 'qwen'],
]);

function modelNameFamily(m: string): 'anthropic' | 'openai' | 'google' | 'deepseek' | null {
  if (!m) return null;
  if (/(?:^|[.:_-])claude(?:$|[-._])/.test(m)) return 'anthropic';
  if (/(?:^|[.:_-])(?:gemini|gemma)(?:$|[-._])/.test(m)) return 'google';
  if (/(?:^|[.:_-])gpt-/.test(m) || /(?:^|[.:])(?:o[0-9](?:-|$)|codex|chatgpt)/.test(m)) return 'openai';
  if (PARTICLE_MODEL_RE.test(m)) return 'deepseek';
  return null;
}

/** Normalize a model's provider family for cross-family review checks (returns null when unknown, opaque router, or host). */
export function authorProviderFamily(provider: string | null, model: string | null = null): string | null {
  const p = (provider ?? '').trim().toLowerCase();
  const m = (model ?? '').trim().toLowerCase();
  if (!p && !m) return null;
  const fromModel = modelNameFamily(m);
  if (fromModel) return fromModel;
  const alias = PROVIDER_FAMILY_ALIASES.get(p);
  if (alias) return alias;
  if (KNOWN_LAB_FAMILIES.has(p)) return p;
  return null;
}

function modelIdFamily(idOrFamily: string | null | undefined): string | null {
  const raw = (idOrFamily ?? '').trim();
  if (!raw || raw.toLowerCase() === 'host') return null;
  const known = MODEL_FAMILIES.find(f => f.family === raw.toLowerCase());
  if (known) return authorProviderFamily(known.provider, known.model);
  const slash = raw.indexOf('/');
  if (slash >= 0) return authorProviderFamily(raw.slice(0, slash), raw.slice(slash + 1));
  return authorProviderFamily(null, raw);
}

/** Return true iff author and reviewer both have recognized provider families and belong to different families. */
export function isCrossFamilyReviewer(authorModelId: string | null | undefined, reviewerModelId: string | null | undefined): boolean {
  const authorFam = modelIdFamily(authorModelId);
  const reviewerFam = modelIdFamily(reviewerModelId);
  if (!authorFam || !reviewerFam) return false;
  return authorFam !== reviewerFam;
}

/** Pick cross-family reviewer families and models for a given authoring provider/model; never same-family. */
export function selectCrossFamilyReviewers(authorProvider: string | null, authorModel: string | null = null): CrossFamilyReviewGuidance {
  const excludedFamily = authorProviderFamily(authorProvider, authorModel);
  if (!excludedFamily) {
    return {
      excludedFamily: null,
      allowedFamilies: ['anthropic', 'openai', 'google'],
      recommended: [],
      primary: null,
    };
  }
  const order: FrontierReviewFamily[] = excludedFamily === 'anthropic'
    ? ['openai', 'google']
    : excludedFamily === 'google'
      ? ['anthropic', 'openai']
      : excludedFamily === 'openai'
        ? ['anthropic', 'google']
        : ['anthropic', 'openai', 'google'];
  const allowedFamilies = order.filter(f => f !== excludedFamily);
  const recommended = allowedFamilies.map(f => FRONTIER_REVIEW_MODELS[f]);
  if (
    allowedFamilies.includes(excludedFamily as FrontierReviewFamily)
    || recommended.some(id => modelIdFamily(id) === excludedFamily)
  ) {
    throw new Error(`invariant violation: cross-family reviewer collides with author family ${excludedFamily}`);
  }
  return {
    excludedFamily,
    allowedFamilies,
    recommended,
    primary: recommended[0] ?? null,
  };
}

function invalid(value: string, where: string, repair: string[], key: PreferenceModelKey = AGENT_MODEL_KEY): AgentModelError {
  if (isAuditOnlyAgentValue(value)) {
    return new AgentModelError(
      `${key} '${sanitize(value)}' in ${where} is restricted to read-only audits`,
      `carbon (google/${newestModel('carbon')}) cannot run in coding loops; use host, a family (${AGENT_MODEL_FAMILY_NAMES.join(', ')}) or a provider-qualified coding model`,
      repair,
      key,
    );
  }
  const example = key === UX_DESIGN_MODEL_KEY ? newestModel('fable') : newestModel('opus');
  return new AgentModelError(
    `${key} '${sanitize(value)}' in ${where} is not a model gstack can use`,
    `use host, a family (${AGENT_MODEL_FAMILY_NAMES.join(', ')}) or a provider-qualified id such as anthropic/${example}`,
    repair,
    key,
  );
}

interface PreferencesSnapshot {
  values: Record<PreferenceModelKey, string | null>;
  duplicates: Set<PreferenceModelKey>;
  warnings: string[];
}

function readPreferencesSnapshot(file: string): PreferencesSnapshot {
  const empty: PreferencesSnapshot = {
    values: { [AGENT_MODEL_KEY]: null, [UX_DESIGN_MODEL_KEY]: null },
    duplicates: new Set(),
    warnings: [],
  };
  let text: string;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return { ...empty, warnings: [`${file} is not a file; ignored`] };
    const bytes = stat.size > PREFERENCES_FILE_MAX_BYTES ? null : fs.readFileSync(file);
    if (!bytes || bytes.length > PREFERENCES_FILE_MAX_BYTES) return { ...empty, warnings: [`${file} is over ${PREFERENCES_FILE_MAX_BYTES} bytes; ignored`] };
    text = bytes.toString('utf-8').replace(/^\uFEFF/, '');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ...empty, warnings: code === 'ENOENT' ? [] : [`${file} is unreadable (${code ?? 'unknown error'}); ignored`] };
  }
  const seen = new Set<PreferenceModelKey>();
  text.split(/\r?\n/).forEach((line, i) => {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) return;
    const m = /^([a-z][a-z0-9_]*):(.*)$/.exec(line);
    if (!m) { empty.warnings.push(`${file}:${i + 1} is not a 'key: value' line; ignored`); return; }
    const k = m[1];
    if (k === AGENT_MODEL_KEY || k === UX_DESIGN_MODEL_KEY) {
      if (seen.has(k)) { empty.duplicates.add(k); return; }
      seen.add(k);
      const parsed = m[2].replace(/\s#.*$/, '').trim().replace(/^(["'])(.*)\1$/, '$2');
      empty.values[k] = parsed === '' ? null : parsed;
      return;
    }
    if (!KNOWN_PREFERENCE_KEYS.has(k)) {
      empty.warnings.push(`${file}:${i + 1} sets '${sanitize(k)}', which gstack does not read from preferences; ignored`);
    }
  });
  return empty;
}

function extractPreferenceKey(snap: PreferencesSnapshot, file: string, key: PreferenceModelKey): { value: string | null; warnings: string[] } {
  if (snap.duplicates.has(key)) throw new AgentModelError(`${file} sets ${key} twice`, `keep one ${key} line`, [`edit ${file}`], key);
  return { value: snap.values[key], warnings: snap.warnings };
}

/** Read a model preference key (default agent_model) from a preferences file: `key: value` lines, # comments, at most 4 KB. Known preference keys pass silently, unknown keys warn; duplicate lines for the requested key are an error. */
export function readPreferencesFile(file: string, key: PreferenceModelKey = AGENT_MODEL_KEY): { value: string | null; warnings: string[] } {
  return extractPreferenceKey(readPreferencesSnapshot(file), file, key);
}

interface ConfigSnapshot {
  configPath: string;
  agent: string | null;
  uxDesign: string | null;
}

/** Read both preference keys from one config.yaml snapshot so fallback never sees a torn read. */
function readConfigSnapshot(env: StateRootEnv, platform: NodeJS.Platform): ConfigSnapshot {
  const root = resolveStateRoot(env, platform);
  const configPath = path.join(root, 'config.yaml');
  let yaml: string;
  try {
    yaml = fs.readFileSync(configPath, 'utf-8');
  } catch {
    return { configPath, agent: null, uxDesign: null };
  }
  let agent: string | null = null;
  let uxDesign: string | null = null;
  for (const line of yaml.split('\n')) {
    const a = /^agent_model:(.*)$/.exec(line);
    if (a) agent = a[1].trim() || null;
    const u = /^ux_design_model:(.*)$/.exec(line);
    if (u) uxDesign = u[1].trim() || null;
  }
  return { configPath, agent, uxDesign };
}

function resolveAgentModelFromSources(
  configValue: string | null,
  configPath: string | null,
  prefsSnap: PreferencesSnapshot | null,
  preferencesPath: string | null,
  request: string | undefined,
): AgentModelSelection {
  let prefs: { value: string | null; warnings: string[] } = { value: null, warnings: [] };
  try {
    if (preferencesPath && prefsSnap) prefs = extractPreferenceKey(prefsSnap, preferencesPath, AGENT_MODEL_KEY);
  } catch (error) {
    if (!(error instanceof AgentModelError) || (request === undefined && configValue === null)) throw error;
    prefs = { value: null, warnings: [`${error.problem}; ignored because a higher-priority source is set`] };
  }
  const candidates: Array<{ kind: AgentModelSourceKind; value: string | null; path: string | null; repair: string[] }> = [
    { kind: 'request', value: request ?? null, path: null, repair: ['pass --request host, a family or <provider>/<model>'] },
    { kind: 'config', value: configValue, path: configPath, repair: ['gstack-config set agent_model <host|family|provider/model>', 'gstack-config unset agent_model'] },
    { kind: 'preferences', value: prefs.value, path: preferencesPath, repair: [`edit agent_model in ${preferencesPath}`] },
  ];
  const winner = candidates.find(c => c.value !== null);
  const base = {
    role: 'agent' as const,
    sources: { config: configValue, configPath, preferences: prefs.value, preferencesPath },
    warnings: prefs.warnings,
    exemptions: AGENT_MODEL_EXEMPTIONS,
  };
  if (!winner) {
    return { ...base, status: 'host', provider: null, model: null, id: null, family: null, value: 'host', source: { kind: 'default', path: null } };
  }
  const parsed = parseAgentModel(winner.value!);
  if (!parsed) throw invalid(winner.value!, winner.kind === 'request' ? 'this request' : winner.path ?? winner.kind, winner.repair);
  const source = { kind: winner.kind, path: winner.path };
  if (parsed.kind === 'host') return { ...base, status: 'host', provider: null, model: null, id: null, family: null, value: 'host', source };
  return { ...base, status: 'selected', provider: parsed.provider, model: parsed.model, id: `${parsed.provider}/${parsed.model}`, family: parsed.family, value: winner.value!.trim(), source };
}

export function resolveAgentModel(opts: { env?: StateRootEnv; platform?: NodeJS.Platform; request?: string } = {}): AgentModelSelection {
  const env = opts.env ?? process.env;
  const reading = readConfigKeyWithRoot('agent_model', env, opts.platform ?? process.platform);
  const configPath = reading.root ? path.join(reading.root, 'config.yaml') : null;
  const preferencesPath = env.GSTACK_PREFERENCES_FILE?.trim() || null;
  const prefsSnap = preferencesPath ? readPreferencesSnapshot(preferencesPath) : null;
  return resolveAgentModelFromSources(reading.value, configPath, prefsSnap, preferencesPath, opts.request);
}

export function renderAgentModel(s: AgentModelSelection): string[] {
  const from = s.source.kind === 'default' ? 'no preference set'
    : s.source.kind === 'request' ? 'requested for this job, not saved'
      : `from agent_model in ${s.source.path}, ${s.source.kind === 'config' ? 'this machine' : 'the preferences file'}`;
  const lines = [s.status === 'host'
    ? `agent: host - keep the running agent's own model and omit the model field (${from})`
    : `agent: ${s.id}${s.family ? ` (${s.family})` : ''} - ${from}`].map(printable);
  lines.push(printable(`  config.yaml agent_model: ${s.sources.config ?? 'unset'}; preferences agent_model: ${s.sources.preferences ?? 'unset'}${s.sources.preferencesPath ? ` (${s.sources.preferencesPath})` : ' (GSTACK_PREFERENCES_FILE unset)'}`));
  lines.push(`  exempt: ${s.exemptions.join('; ')}`);
  lines.push('  change it on this machine: gstack-config set agent_model <host|family|provider/model>; keep it across Capy machines: agent_model in the skill folder\'s preferences.yaml');
  for (const w of s.warnings) lines.push(`  warning: ${sanitize(w)}`);
  return lines;
}

export function resolveUxDesignModel(opts: { env?: StateRootEnv; platform?: NodeJS.Platform; request?: string } = {}): UxDesignModelSelection {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const configSnap = readConfigSnapshot(env, platform);
  const configPath = configSnap.uxDesign !== null ? configSnap.configPath : null;
  const preferencesPath = env.GSTACK_PREFERENCES_FILE?.trim() || null;
  const prefsSnap = preferencesPath ? readPreferencesSnapshot(preferencesPath) : null;
  let prefs: { value: string | null; warnings: string[] } = { value: null, warnings: [] };
  try {
    if (preferencesPath && prefsSnap) prefs = extractPreferenceKey(prefsSnap, preferencesPath, UX_DESIGN_MODEL_KEY);
  } catch (error) {
    if (!(error instanceof AgentModelError) || (opts.request === undefined && configSnap.uxDesign === null)) throw error;
    prefs = { value: null, warnings: [`${error.problem}; ignored because a higher-priority source is set`] };
  }
  const candidates: Array<{ kind: AgentModelSourceKind; value: string | null; path: string | null; repair: string[] }> = [
    { kind: 'request', value: opts.request ?? null, path: null, repair: ['pass --request host, a family or <provider>/<model>'] },
    { kind: 'config', value: configSnap.uxDesign, path: configPath, repair: ['gstack-config set ux_design_model <host|family|provider/model>', 'gstack-config unset ux_design_model'] },
    { kind: 'preferences', value: prefs.value, path: preferencesPath, repair: [`edit ux_design_model in ${preferencesPath}`] },
  ];
  const winner = candidates.find(c => c.value !== null);
  if (winner) {
    const parsed = parseAgentModel(winner.value!);
    if (!parsed) throw invalid(winner.value!, winner.kind === 'request' ? 'this request' : winner.path ?? winner.kind, winner.repair, UX_DESIGN_MODEL_KEY);
    const source = { kind: winner.kind, path: winner.path };
    const sources = { config: configSnap.uxDesign, configPath, preferences: prefs.value, preferencesPath, agentFallback: null };
    if (parsed.kind === 'host') {
      return {
        role: 'ux_design',
        status: 'host',
        provider: null,
        model: null,
        id: null,
        family: null,
        value: 'host',
        fallbackToAgent: false,
        source,
        sources,
        crossFamilyReview: selectCrossFamilyReviewers(null, null),
        scope: UX_DESIGN_SCOPE,
        warnings: prefs.warnings,
        exemptions: AGENT_MODEL_EXEMPTIONS,
      };
    }
    return {
      role: 'ux_design',
      status: 'selected',
      provider: parsed.provider,
      model: parsed.model,
      id: `${parsed.provider}/${parsed.model}`,
      family: parsed.family,
      value: winner.value!.trim(),
      fallbackToAgent: false,
      source,
      sources,
      crossFamilyReview: selectCrossFamilyReviewers(parsed.provider, parsed.model),
      scope: UX_DESIGN_SCOPE,
      warnings: prefs.warnings,
      exemptions: AGENT_MODEL_EXEMPTIONS,
    };
  }
  const agentConfigPath = configSnap.agent !== null ? configSnap.configPath : null;
  let agent: AgentModelSelection;
  try {
    agent = resolveAgentModelFromSources(configSnap.agent, agentConfigPath, prefsSnap, preferencesPath, undefined);
  } catch (error) {
    if (error instanceof AgentModelError) {
      throw new AgentModelError(`${error.problem} (while falling back from unset ux_design_model to agent_model)`, error.cause, error.repair, error.key);
    }
    throw error;
  }
  const warnings = [...new Set([...prefs.warnings, ...agent.warnings])];
  const isDefaultHost = agent.status === 'host' && agent.source.kind === 'default';
  return {
    role: 'ux_design',
    status: agent.status,
    provider: agent.provider,
    model: agent.model,
    id: agent.id,
    family: agent.family,
    value: agent.value,
    fallbackToAgent: true,
    source: isDefaultHost
      ? { kind: 'default', path: null, agentSource: 'default' }
      : { kind: 'agent_fallback', path: agent.source.path, agentSource: agent.source.kind },
    sources: {
      config: configSnap.uxDesign,
      configPath,
      preferences: prefs.value,
      preferencesPath,
      agentFallback: isDefaultHost ? null : agent.value,
    },
    crossFamilyReview: selectCrossFamilyReviewers(agent.provider, agent.model),
    scope: UX_DESIGN_SCOPE,
    warnings,
    exemptions: AGENT_MODEL_EXEMPTIONS,
  };
}

export function renderUxDesignModel(s: UxDesignModelSelection): string[] {
  const from = s.source.kind === 'default' ? 'no ux_design_model or agent_model preference set'
    : s.source.kind === 'request' ? 'requested for this job, not saved'
      : s.source.kind === 'agent_fallback'
        ? `fell back to agent_model (from ${s.source.path ?? s.source.agentSource ?? 'agent_model'}, ${s.source.agentSource === 'config' ? 'this machine' : 'the preferences file'})`
        : `from ux_design_model in ${s.source.path}, ${s.source.kind === 'config' ? 'this machine' : 'the preferences file'}`;
  const lines = [s.status === 'host'
    ? `ux_design: host - keep the running agent's own model and omit the model field (${from})`
    : `ux_design: ${s.id}${s.family ? ` (${s.family})` : ''} - ${from}`].map(printable);
  const fallbackNote = s.fallbackToAgent && s.sources.agentFallback ? `; fallback agent_model: ${s.sources.agentFallback}` : '';
  lines.push(printable(`  config.yaml ux_design_model: ${s.sources.config ?? 'unset'}; preferences ux_design_model: ${s.sources.preferences ?? 'unset'}${s.sources.preferencesPath ? ` (${s.sources.preferencesPath})` : ' (GSTACK_PREFERENCES_FILE unset)'}${fallbackNote}`));
  const cfr = s.crossFamilyReview;
  lines.push(printable(cfr.excludedFamily
    ? `  cross-family reviewers: ${cfr.recommended.join(', ')} (allowed families: ${cfr.allowedFamilies.join(', ')}; excludes: ${cfr.excludedFamily})`
    : s.status === 'selected'
      ? `  cross-family reviewers: provider family for ${s.id} is unrecognized; choose a reviewer from a different model provider family (allowed frontier families: ${cfr.allowedFamilies.join(', ')})`
      : `  cross-family reviewers: choose a provider family different from the running host (allowed frontier families: ${cfr.allowedFamilies.join(', ')})`));
  lines.push(`  scope: strictly ${s.scope.strictlyFor}; keep ${s.scope.keepOnAgentModel} on agent_model (e.g. google/gemini-4-neon xhigh)`);
  lines.push(`  exempt: ${s.exemptions.join('; ')}`);
  lines.push('  change it on this machine: gstack-config set ux_design_model <host|family|provider/model>; keep it across Capy machines: ux_design_model in the skill folder\'s preferences.yaml');
  for (const w of s.warnings) lines.push(`  warning: ${sanitize(w)}`);
  return lines;
}
