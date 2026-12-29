/**
 * pricing — the per-model price table gstack's estimators share (plan E1;
 * moved from test/helpers/pricing.ts, which re-exports it). Prices are USD
 * per million tokens as of `as_of`; update quarterly from the provider pages.
 *
 * What the table can and cannot promise (why every admission is an
 * *estimate* and `lib/spend-ledger.ts` reconciles actual cost at settle time):
 * the rows price standard text tokens only. EXCLUDED billing categories, each
 * of which appears on the invoice and not here:
 *   - prompt-cache writes (cache *reads* are priced when `cached_input_per_mtok`
 *     is set, else at the historical 10% of input)
 *   - tool and connector fees (web search, code execution, file search, MCP)
 *   - service-tier multipliers (priority / flex / batch) and long-context
 *     surcharges above a provider's standard window
 *   - image, audio and video tokens
 *   - subscription seats and CLI-metered runs (a Codex CLI or host-subagent
 *     call is `unknown` spend, never zero: lib/spend-ledger.ts `settle(…, 'unknown')`)
 * When a model is not in the table, `estimateCostUsd` returns 0 with one
 * stderr warning per model; `hasPricing` is the dry-run check that refuses to
 * start a priced run on such a model (bin/gstack-eval-plan dry-run).
 *   - Anthropic: https://www.anthropic.com/pricing#api
 *   - OpenAI: https://openai.com/api/pricing/
 *   - Google AI: https://ai.google.dev/gemini-api/docs/pricing
 *   - Voyage AI (embeddings, rerankers): https://docs.voyageai.com/docs/pricing
 */
import { evalFrontier } from './eval-frontier';

/**
 * No historical model in any new eval (Garry, 2026-12-23), a vendor's official judge or gpt-4o included. A plan frozen
 * before this date keeps the older point releases and vendor-default lines it named.
 */
export const HISTORICAL_MODELS_SINCE = '2026-12-23';

export interface ModelPricing {
  input_per_mtok: number;
  output_per_mtok: number;
  cached_input_per_mtok?: number;
  /** Prompt-cache write price (USD/MTok) when a provider bills writes separately from base input. */
  cache_write_per_mtok?: number;
  /**
   * Set when a newer major generation of this model's family has its own row
   * here, or when a newer point release of the same tier does (Opus 5.5,
   * GPT-6.2 Astra) or evals dropped the tier (GPT-6.2 Sol): the row that replaces it, read from lib/eval-frontier.ts
   * where that has a pointer. Only gstack-eval-plan reads it, to refuse the model in
   * every role a plan chooses (R116, docs/TESTING_INTERNALS.md#frontier-models-under-test);
   * prices and ordinary defaults don't.
   */
  superseded_by?: string;
  /** With superseded_by: a plan whose `frozen:` date is before this one keeps the model. */
  superseded_since?: string; // YYYY-MM-DD
  /** Set to false for read-only audit/calibration-only models that remain priceable for calibration/priceGate but are never admitted as eval arms. */
  eval_arm?: false;
  as_of: string; // YYYY-MM
}

/** Billing categories the table does not price; printed by the dry-run checklist. */
export const EXCLUDED_BILLING_CATEGORIES: readonly string[] = Object.freeze([
  'prompt-cache writes',
  'tool and connector fees (web search, code execution, file search, MCP)',
  'service-tier multipliers (priority, flex, batch) and long-context surcharges',
  'image, audio and video tokens',
  'subscription seats and CLI-metered runs (recorded as unknown spend)',
]);

export const PRICING: Record<string, ModelPricing> = {
  // Claude (Anthropic)
  // https://platform.claude.com/docs/en/models/fable-5-2/overview#pricing (fetched 2026-11-24)
  'claude-fable-5-2':  { input_per_mtok: 8.00,  output_per_mtok: 40.00, cached_input_per_mtok: 0.20, as_of: '2026-11' },
  // https://platform.claude.com/docs/en/models/fable-5-1/overview#pricing
  'claude-fable-5-1':  { input_per_mtok: 10.00, output_per_mtok: 50.00, cached_input_per_mtok: 0.25, superseded_by: evalFrontier('anthropic/fable'), superseded_since: HISTORICAL_MODELS_SINCE, as_of: '2026-09' },
  // https://platform.claude.com/docs/en/models/opus-5-6/overview#pricing (fetched 2026-12-22)
  'claude-opus-5-6':    { input_per_mtok: 4.00,  output_per_mtok: 20.00, cached_input_per_mtok: 0.20, as_of: '2026-12' },
  // https://platform.claude.com/docs/en/models/opus-5-5/overview#pricing (list prices effective 2026-10-07)
  'claude-opus-5-5':    { input_per_mtok: 4.00,  output_per_mtok: 20.00, cached_input_per_mtok: 0.20, superseded_by: evalFrontier('anthropic/opus'), superseded_since: HISTORICAL_MODELS_SINCE, as_of: '2026-10' },
  // https://platform.claude.com/docs/en/about-claude/pricing (fetched 2026-10-12)
  'claude-opus-4-7':    { input_per_mtok: 5.00,  output_per_mtok: 25.00, cached_input_per_mtok: 0.50, superseded_by: evalFrontier('anthropic/opus'), as_of: '2026-10' },
  // https://platform.claude.com/docs/en/models/sonnet-5-6/overview#pricing (fetched 2026-12-23)
  'claude-sonnet-5-6':  { input_per_mtok: 2.00,  output_per_mtok: 10.00, cached_input_per_mtok: 0.10, as_of: '2026-12' },
  // https://platform.claude.com/docs/en/about-claude/pricing (fetched 2026-10-12)
  'claude-sonnet-5-5':  { input_per_mtok: 2.00,  output_per_mtok: 10.00, cached_input_per_mtok: 0.10, superseded_by: evalFrontier('anthropic/sonnet'), superseded_since: HISTORICAL_MODELS_SINCE, as_of: '2026-10' },
  'claude-sonnet-4-6':  { input_per_mtok: 3.00,  output_per_mtok: 15.00, superseded_by: evalFrontier('anthropic/sonnet'), as_of: '2026-04' },
  // https://platform.claude.com/docs/en/about-claude/pricing (fetched 2026-10-31; standard tier, prompts up to
  // 100,000 tokens; the $0.50 / $2.50 / $0.05 rate above that is excluded like the other long-context surcharges)
  'claude-haiku-5-5':   { input_per_mtok: 0.10,  output_per_mtok: 0.50,  cached_input_per_mtok: 0.01, as_of: '2026-10' },
  'claude-haiku-4-5':   { input_per_mtok: 1.00,  output_per_mtok: 5.00,  superseded_by: evalFrontier('anthropic/haiku'), as_of: '2026-04' },

  // OpenAI (GPT + o-series)
  // https://developers.openai.com/api/docs/models/gpt-6-astra
  'gpt-6-astra':        { input_per_mtok: 10.00, output_per_mtok: 50.00, cached_input_per_mtok: 1.00, superseded_by: evalFrontier('openai/frontier'), superseded_since: HISTORICAL_MODELS_SINCE, as_of: '2026-09' },
  // https://developers.openai.com/api/docs/models/gpt-6.1-sol (standard tier, up to 272K input)
  'gpt-6.1-sol':        { input_per_mtok: 2.00,  output_per_mtok: 10.00, cached_input_per_mtok: 0.10, superseded_by: evalFrontier('openai/frontier'), superseded_since: HISTORICAL_MODELS_SINCE, as_of: '2026-10' },
  // https://developers.openai.com/api/docs/models/gpt-6.2-sol (fetched 2026-11-21; standard tier, up to 272K input)
  'gpt-6.2-sol':        { input_per_mtok: 2.00,  output_per_mtok: 10.00, cached_input_per_mtok: 0.10, superseded_by: evalFrontier('openai/frontier'), superseded_since: HISTORICAL_MODELS_SINCE, as_of: '2026-11' },
  // https://developers.openai.com/api/docs/models/gpt-6.2-astra (fetched 2026-11-21; standard tier, up to 272K input)
  'gpt-6.2-astra':      { input_per_mtok: 8.00,  output_per_mtok: 40.00, cached_input_per_mtok: 0.40, superseded_by: evalFrontier('openai/frontier'), superseded_since: HISTORICAL_MODELS_SINCE, as_of: '2026-11' },
  // https://developers.openai.com/api/docs/models/gpt-6.3-astra (fetched 2026-12-11; standard tier, up to 272K input;
  // OpenAI Responses cache_write_tokens bill at $10/MTok in the <=272K tier; >272K long-context surcharges are excluded
  // like the other models in EXCLUDED_BILLING_CATEGORIES)
  'gpt-6.3-astra':      { input_per_mtok: 8.00,  output_per_mtok: 40.00, cached_input_per_mtok: 0.40, cache_write_per_mtok: 10.00, as_of: '2026-12' },
  // https://developers.openai.com/api/docs/models/gpt-6-luna (fetched 2026-10-31; standard tier, up to 272K input)
  'gpt-6-luna':         { input_per_mtok: 0.10,  output_per_mtok: 0.50,  cached_input_per_mtok: 0.01, as_of: '2026-10' },
  'gpt-5.4':            { input_per_mtok: 2.50,  output_per_mtok: 10.00, superseded_by: evalFrontier('openai/frontier'), as_of: '2026-04' },
  // https://developers.openai.com/api/docs/models/gpt-4o (fetched 2026-10-13; gbrain's LongMemEval judge, the official scorer's model;
  // the alias only: the gpt-4o-2024-05-13 snapshot has its own price)
  'gpt-4o':             { input_per_mtok: 2.50,  output_per_mtok: 10.00, cached_input_per_mtok: 1.25, superseded_by: evalFrontier('openai/frontier'), as_of: '2026-10' },
  'gpt-5.4-mini':       { input_per_mtok: 0.60,  output_per_mtok: 2.40,  superseded_by: 'gpt-6-luna', as_of: '2026-04' },
  'o3':                 { input_per_mtok: 15.00, output_per_mtok: 60.00, superseded_by: evalFrontier('openai/frontier'), as_of: '2026-04' },
  'o4-mini':            { input_per_mtok: 1.10,  output_per_mtok: 4.40,  superseded_by: 'gpt-6-luna', as_of: '2026-04' },

  // Google
  // https://ai.google.dev/gemini-api/docs/pricing (fetched 2026-12-06; standard tier; thinking tokens bill as output)
  'gemini-4-neon':      { input_per_mtok: 3.00,  output_per_mtok: 15.00, cached_input_per_mtok: 0.15, as_of: '2026-12' },
  // https://aistudio.google.com/docs/pricing (fetched 2026-12-06; paid standard tier; thinking tokens bill as output;
  // read-only audit and panel calibration model only — never an eval arm per docs/model-policy.md)
  'gemini-4-carbon':    { input_per_mtok: 4.00,  output_per_mtok: 20.00, cached_input_per_mtok: 0.20, eval_arm: false, as_of: '2026-12' },
  // https://ai.google.dev/gemini-api/docs/pricing (fetched 2026-10-31; the rates starting 2026-12-01, so estimates
  // never under-price; through 2026-11-30 the page lists $2.00 / $10.00 / $0.10 cached; thinking tokens bill as output)
  'gemini-4-argon':     { input_per_mtok: 4.00,  output_per_mtok: 20.00, cached_input_per_mtok: 0.20, superseded_by: evalFrontier('google/frontier'), superseded_since: HISTORICAL_MODELS_SINCE, as_of: '2026-10' },
  // https://ai.google.dev/gemini-api/docs/pricing (fetched 2026-10-12; standard tier through 2026-12-31,
  // the page lists $1.50 / $7.50 / $0.15 cached starting 2027-01-01)
  'gemini-3.8-flash':   { input_per_mtok: 0.75,  output_per_mtok: 3.75,  cached_input_per_mtok: 0.075, as_of: '2026-10' },
  // https://ai.google.dev/gemini-api/docs/pricing (fetched 2026-10-12; same schedule as gemini-3.8-flash)
  'gemini-3.6-flash':   { input_per_mtok: 0.75,  output_per_mtok: 3.75,  cached_input_per_mtok: 0.075, superseded_by: 'gemini-3.8-flash', superseded_since: HISTORICAL_MODELS_SINCE, as_of: '2026-10' },
  // https://ai.google.dev/gemini-api/docs/pricing (fetched 2026-10-12; prompts <= 200k tokens, the long-context rate is excluded)
  'gemini-3.1-pro-preview': { input_per_mtok: 2.00, output_per_mtok: 12.00, cached_input_per_mtok: 0.20, superseded_by: evalFrontier('google/frontier'), as_of: '2026-10' },
  'gemini-2.5-pro':     { input_per_mtok: 1.25,  output_per_mtok: 5.00,  superseded_by: evalFrontier('google/frontier'), as_of: '2026-04' },
  'gemini-2.5-flash':   { input_per_mtok: 0.30,  output_per_mtok: 1.20,  superseded_by: 'gemini-3.8-flash', as_of: '2026-04' },

  // Particle AI: https://docs.particle.ai/usage-billing (fetched 2026-10-30; peak rates, off-peak and flex are 50% lower;
  // OpenRouter serves particle-ai/particle-1 at the same rates)
  'particle-1':         { input_per_mtok: 0.25,  output_per_mtok: 1.00,  cached_input_per_mtok: 0.03, as_of: '2026-10' },
  // https://openrouter.ai/deepseek/deepseek-v4.1-flash-1017 (fetched 2026-10-30; the route the model panel runs it on)
  'deepseek-v4.1-flash-1017': { input_per_mtok: 0.15, output_per_mtok: 0.60, cached_input_per_mtok: 0.003, as_of: '2026-10' },
  // https://api-docs.deepseek.com/quick_start/pricing/ (fetched 2026-12-06; peak rates so estimates never under-price; off-peak is 50% lower)
  'deepseek-v4-pro':    { input_per_mtok: 1.32,  output_per_mtok: 3.96,  cached_input_per_mtok: 0.044, as_of: '2026-12' },
  // https://docs.grok.com/developers/models/grok-4.7 (fetched 2026-12-06; standard tier, prompts up to 200K tokens;
  // the long-context rate above 200K is excluded like the other long-context surcharges in EXCLUDED_BILLING_CATEGORIES)
  'grok-4.7':           { input_per_mtok: 2.00,  output_per_mtok: 6.00,  cached_input_per_mtok: 0.50, as_of: '2026-12' },
  // https://dev.meta.ai/docs/pricing-rate-limits (fetched 2026-12-06; Standard mode)
  'muse-spark-1.3':     { input_per_mtok: 1.25,  output_per_mtok: 4.25,  cached_input_per_mtok: 0.15, as_of: '2026-12' },
};

/**
 * Embedding models bill input tokens only (output_per_mtok 0), so they live
 * beside PRICING rather than in it: eval arms never resolve to an embedding
 * model, but a call plan (docs/eval-calls.md) prices gbrain's embedding calls.
 */
export const EMBEDDING_PRICING: Record<string, ModelPricing> = {
  // https://docs.voyageai.com/docs/pricing (fetched 2026-10-12; list price after the free-token allowance)
  'voyage-4':             { input_per_mtok: 0.06, output_per_mtok: 0, as_of: '2026-10' },
  'voyage-4-large':       { input_per_mtok: 0.12, output_per_mtok: 0, as_of: '2026-10' },
  'voyage-4-lite':        { input_per_mtok: 0.02, output_per_mtok: 0, as_of: '2026-10' },
  'voyage-code-4':        { input_per_mtok: 0.12, output_per_mtok: 0, as_of: '2026-10' },
  'voyage-code-3':        { input_per_mtok: 0.18, output_per_mtok: 0, as_of: '2026-10' },
  'voyage-3-large':       { input_per_mtok: 0.18, output_per_mtok: 0, as_of: '2026-10' },
  'voyage-multimodal-3':  { input_per_mtok: 0.12, output_per_mtok: 0, as_of: '2026-10' }, // text tokens; pixels excluded
  // https://docs.voyageai.com/docs/pricing (fetched 2026-10-13; rerankers bill query tokens x documents plus document tokens)
  'rerank-2.5':           { input_per_mtok: 0.05, output_per_mtok: 0, as_of: '2026-10' },
  'rerank-2.5-lite':      { input_per_mtok: 0.02, output_per_mtok: 0, as_of: '2026-10' },
  // https://developers.openai.com/api/docs/pricing (fetched 2026-10-12)
  'text-embedding-3-large': { input_per_mtok: 0.13, output_per_mtok: 0, as_of: '2026-10' },
  'text-embedding-3-small': { input_per_mtok: 0.02, output_per_mtok: 0, as_of: '2026-10' },
  // https://ai.google.dev/gemini-api/docs/pricing (fetched 2026-10-12; text input, standard tier)
  'gemini-embedding-2':   { input_per_mtok: 0.20, output_per_mtok: 0, as_of: '2026-10' },
};

/**
 * A provider-prefixed id (`openai/gpt-6-astra`, `anthropic/claude-fable-5-1`,
 * or gbrain's `voyage:voyage-4`) resolves to its table row, and so does a
 * dated Claude snapshot (`claude-haiku-4-5-20251001`, Anthropic's `-YYYYMMDD`
 * form), which bills at its alias's price. Dated OpenAI snapshots are not
 * folded: some are priced differently from their alias.
 */
export function pricingRow(model: string | undefined): ModelPricing | undefined {
  if (!model) return undefined;
  const bare = model.replace(/^[a-z-]+[/:]/, '');
  const undated = /^claude-/.test(bare) ? bare.replace(/-\d{8}$/, '') : bare;
  return PRICING[model] ?? PRICING[bare] ?? PRICING[undated] ?? EMBEDDING_PRICING[model] ?? EMBEDDING_PRICING[bare];
}

export function hasPricing(model: string | undefined): boolean {
  return pricingRow(model) !== undefined;
}

/** True when a priced model is marked read-only audit/calibration-only (eval_arm: false) and cannot run as an eval arm. */
export function isDisallowedEvalArm(model: string | undefined): boolean {
  return pricingRow(model)?.eval_arm === false;
}

/** gpt-4o in any variant, snapshot or provider form (`openrouter:openai/gpt-4o`, `gpt-4o-mini-2024-07-18`, `chatgpt-4o-latest`), priced or not. */
const GPT_4O = /^(?:chatgpt-4o|gpt-4o)(?:$|-)/;

/**
 * A model id's family and generation: `claude-<tier>-<major>[-<minor>]` or the older `claude-<major>[-<minor>]-<tier>`,
 * `gpt-<major>[.<minor>][-<tier>]`, `o<major>` and `gemini-<major>[.<minor>]-<tier>`, with `small` for a mini or nano size;
 * null for any other id.
 */
function generationOf(id: string): { family: string; tier: string; major: number; minor: number; small: boolean } | null {
  const small = /(?:^|-)(?:mini|nano)(?:-|$)/.test(id);
  const m = /^claude-(?<tier>opus|sonnet|haiku|fable)-(?<major>\d+)(?:-(?<minor>\d{1,2})(?!\d))?(?!\w)/.exec(id) ?? /^claude-(?<major>\d+)(?:-(?<minor>\d+))?-(?<tier>opus|sonnet|haiku|fable)(?:-|$)/.exec(id);
  if (m) return { family: `claude-${m.groups!.tier}`, tier: m.groups!.tier!, major: Number(m.groups!.major), minor: Number(m.groups!.minor ?? 0), small };
  const g = /^(gpt-|o)(\d+)(?:\.(\d+))?(?:-([a-z]+)|-|$)/.exec(id);
  if (g) return { family: g[1] === 'o' ? 'o' : 'gpt', tier: g[4] ?? '', major: Number(g[2]), minor: Number(g[3] ?? 0), small };
  const ge = /^gemini-(\d+)(?:\.(\d+))?-([a-z]+)/.exec(id);
  return ge ? { family: `gemini-${ge[3]}`, tier: ge[3]!, major: Number(ge[1]), minor: Number(ge[2] ?? 0), small } : null;
}

/** The hyphenated Claude id behind a Bedrock (`us.anthropic.claude-opus-5-5-v1:0`) or OpenRouter (`claude-opus-5.5`) spelling; any other segment unchanged. */
const claudeSpelling = (segment: string) => { const id = segment.replace(/^(?:[a-z-]+\.)*anthropic\./, ''); return id.startsWith('claude-') ? id.replaceAll('.', '-') : segment; };

/**
 * The replacement for an unpriced id whose family has rows here and that is older than they are. An older major generation
 * than the family's current rows (or than every row, when all of them are superseded) takes the superseded_by of the
 * family's newest marked row of the same size, else its newest current row. A point release no newer than a marked row of
 * its tier and major generation (`claude-opus-5`, `anthropic/claude-opus-5.5`, `openai/gpt-6.2-astra:batch`) takes that row's superseded_by and
 * superseded_since. A newer or unknown id, or a family with no row, is null.
 */
function olderGeneration(model: string): { replacement: string; since?: string } | null {
  const segment = model.trim().toLowerCase().split(/[:/]/).find(s => generationOf(claudeSpelling(s))) ?? '';
  const id = claudeSpelling(segment).replace(/-\d{8}$/, '');
  const gen = generationOf(id);
  if (!gen) return null;
  const rows = Object.entries(PRICING).flatMap(([row, p]) => { const g = generationOf(row); return g?.family === gen.family ? [{ row, p, g }] : []; }).sort((a, b) => b.g.major - a.g.major || b.g.minor - a.g.minor);
  if (!rows.length) return null;
  const current = rows.filter(r => !r.p.superseded_by);
  const marked = rows.filter(r => r.p.superseded_by);
  if (gen.major >= (current.length ? current[0]!.g.major : rows[0]!.g.major + 1)) {
    const release = marked.find(r => r.g.tier === gen.tier && r.g.major === gen.major && r.g.minor >= gen.minor);
    return release ? { replacement: release.p.superseded_by!, since: release.p.superseded_since } : null;
  }
  const replacement = (marked.find(r => r.g.small === gen.small) ?? marked[0])?.p.superseded_by ?? current[0]!.row;
  return { replacement, since: generationOf(segment) ? undefined : HISTORICAL_MODELS_SINCE };
}

/**
 * The current model that replaces `model` in a new eval when it is gpt-4o, a row marked `superseded_by` or an unpriced
 * older id of a priced family (R116), else null. `frozen` is the plan's `frozen:` date: a plan frozen before the
 * replacement took effect keeps the model.
 */
export function currentReplacement(model: string, frozen?: string | null): string | null {
  const segments = model.trim().toLowerCase().split(/[:/]/);
  if (segments.some(s => GPT_4O.test(s))) return segments.some(s => /4o-mini/.test(s)) ? 'gpt-6-luna' : PRICING['gpt-4o']!.superseded_by!;
  const row = pricingRow(model);
  const stale = row ? row.superseded_by ? { replacement: row.superseded_by, since: row.superseded_since } : null : olderGeneration(model);
  return !stale || (frozen && stale.since && frozen < stale.since) ? null : stale.replacement;
}

const WARNED = new Set<string>();

export function estimateCostUsd(
  tokens: { input: number; output: number; cached?: number; cache_write?: number },
  model: string | undefined
): number {
  if (!model) return 0;
  const row = pricingRow(model);
  if (!row) {
    if (!WARNED.has(model)) {
      WARNED.add(model);
      console.error(`WARN: no pricing for model ${model}; returning 0. Add it to lib/pricing.ts.`);
    }
    return 0;
  }
  // This helper expects uncached input, cache reads, and cache writes as disjoint counts.
  // Preserve the historical 10% rate for rows without an explicit cache-read price, and
  // fall back to input_per_mtok when a row has no explicit cache_write_per_mtok.
  const cachedRate = row.cached_input_per_mtok ?? row.input_per_mtok * 0.1;
  const cacheWriteRate = row.cache_write_per_mtok ?? row.input_per_mtok;
  const inputCost = tokens.input * row.input_per_mtok / 1_000_000;
  const cachedCost = (tokens.cached ?? 0) * cachedRate / 1_000_000;
  const cacheWriteCost = (tokens.cache_write ?? 0) * cacheWriteRate / 1_000_000;
  const outputCost = tokens.output * row.output_per_mtok / 1_000_000;
  return +(inputCost + cachedCost + cacheWriteCost + outputCost).toFixed(6);
}

/**
 * Token classes of one OpenAI Responses API or Codex CLI `turn.completed` usage block.
 * In OpenAI Responses / Codex usage, `cached_tokens` / `cached_input_tokens` and
 * `cache_write_tokens` / `cache_write_input_tokens` are disjoint subsets of `input_tokens`,
 * and reasoning tokens are a subset of `output_tokens`.
 */
export interface OpenAIResponsesUsage {
  input_tokens?: number;
  output_tokens?: number;
  cached_input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_write_input_tokens?: number;
  cache_write_tokens?: number;
  input_tokens_details?: {
    cached_tokens?: number;
    cache_write_tokens?: number;
  };
}

/**
 * Cost of one OpenAI Responses / Codex usage block at its model's row, pricing
 * prompt-cache writes at `cache_write_per_mtok` (e.g. $10/MTok for gpt-6.3-astra)
 * when set on the row, else at `input_per_mtok`. Undefined when the model has no
 * price row: an unpriced model's usage is unknown cost, never zero.
 */
/**
 * Normalize one OpenAI Responses / Codex usage block into disjoint token classes
 * (input = uncached input, cached = cache reads, cacheWrite = cache writes, output).
 */
export function splitOpenAIResponsesUsage(
  usage: OpenAIResponsesUsage,
): { input: number; cached: number; cacheWrite: number; output: number } {
  const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
  const rawCached = count(
    usage.cached_input_tokens ?? usage.cache_read_input_tokens ?? usage.input_tokens_details?.cached_tokens,
  );
  const rawCacheWrite = count(
    usage.cache_write_input_tokens ?? usage.cache_write_tokens ?? usage.input_tokens_details?.cache_write_tokens,
  );
  const hasTotalInput = typeof usage.input_tokens === 'number' && Number.isFinite(usage.input_tokens);
  const totalInput = hasTotalInput ? count(usage.input_tokens) : rawCached + rawCacheWrite;
  const cached = Math.min(rawCached, totalInput);
  const remaining = Math.max(0, totalInput - cached);
  const cacheWrite = Math.min(rawCacheWrite, remaining);
  const input = Math.max(0, remaining - cacheWrite);
  return { input, cached, cacheWrite, output: count(usage.output_tokens) };
}

export function openaiResponsesUsageCostUsd(
  usage: OpenAIResponsesUsage,
  model: string | undefined,
): number | undefined {
  const row = pricingRow(model);
  if (!row) return undefined;
  const split = splitOpenAIResponsesUsage(usage);
  const cachedRate = row.cached_input_per_mtok ?? row.input_per_mtok * 0.1;
  const cacheWriteRate = row.cache_write_per_mtok ?? row.input_per_mtok;
  const total = (split.input * row.input_per_mtok
    + split.cached * cachedRate
    + split.cacheWrite * cacheWriteRate
    + split.output * row.output_per_mtok) / 1_000_000;
  return +total.toFixed(6);
}

/** Token classes of one Anthropic Messages usage block, as Claude Code's stream-json and session transcripts carry it. */
export interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number };
}

/** Anthropic bills a prompt-cache write at 1.25x input for the 5-minute TTL and 2x for the 1-hour TTL. */
export const CACHE_WRITE_MULTIPLIER = { ephemeral_5m: 1.25, ephemeral_1h: 2 } as const;

/**
 * Cost of one usage block at its model's row, prompt-cache writes included
 * (unlike estimateCostUsd). Undefined when the model has no price row: an
 * unpriced model's usage is unknown cost, never zero.
 */
export function anthropicUsageCostUsd(usage: AnthropicUsage, model: string | undefined): number | undefined {
  const row = pricingRow(model);
  if (!row) return undefined;
  const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
  const oneHour = count(usage.cache_creation?.ephemeral_1h_input_tokens);
  const fiveMinute = typeof usage.cache_creation?.ephemeral_5m_input_tokens === 'number'
    ? count(usage.cache_creation.ephemeral_5m_input_tokens) : Math.max(0, count(usage.cache_creation_input_tokens) - oneHour);
  const cachedRate = row.cached_input_per_mtok ?? row.input_per_mtok * 0.1;
  return (count(usage.input_tokens) * row.input_per_mtok
    + count(usage.cache_read_input_tokens) * cachedRate
    + fiveMinute * row.input_per_mtok * CACHE_WRITE_MULTIPLIER.ephemeral_5m
    + oneHour * row.input_per_mtok * CACHE_WRITE_MULTIPLIER.ephemeral_1h
    + count(usage.output_tokens) * row.output_per_mtok) / 1_000_000;
}

/**
 * Billed cost of a session's assistant messages, subagent (sidechain) turns
 * included. A message streams as several events sharing one message id whose
 * usage grows, so each id counts once at its largest output. Each message is
 * priced at its own model, else `fallbackModel`. Undefined when no message
 * carries usage or any message's model has no price row.
 */
export function streamedUsageCostUsd(
  events: ReadonlyArray<{ message?: { id?: unknown; model?: unknown; usage?: unknown } } | null | undefined>,
  fallbackModel?: string,
): number | undefined {
  const byId = new Map<string, { model?: string; usage: AnthropicUsage }>();
  for (const event of events) {
    const message = event?.message;
    const usage = message?.usage as AnthropicUsage | undefined;
    if (!usage || typeof usage !== 'object' || typeof message!.id !== 'string' || message!.model === '<synthetic>') continue;
    const seen = byId.get(message!.id);
    if (!seen || (usage.output_tokens ?? 0) >= (seen.usage.output_tokens ?? 0)) {
      byId.set(message!.id, { model: typeof message!.model === 'string' ? message!.model : fallbackModel, usage });
    }
  }
  if (byId.size === 0) return undefined;
  let total = 0;
  for (const { model, usage } of byId.values()) {
    const cost = anthropicUsageCostUsd(usage, model);
    if (cost === undefined) return undefined;
    total += cost;
  }
  return +total.toFixed(6);
}
