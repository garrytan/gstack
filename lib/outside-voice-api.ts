/**
 * outside-voice-api — the `api` runner's transport (plan B3): one direct
 * model call with OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY or
 * MISTRAL_API_KEY, chosen by the model's family. It is a supplied-input review: the model sees the prompt bytes and
 * nothing else (no repository, no tools), and the runner labels the record so
 * it is never silently equal to a repo-reading review. Every send writes an
 * egress receipt first (lib/egress-receipt.ts). Base URLs honor the providers'
 * own environment variables (OPENAI_BASE_URL, ANTHROPIC_BASE_URL,
 * GEMINI_BASE_URL, MISTRAL_BASE_URL) so a test
 * can point them at a local server.
 */
import { isOfflineEnv } from './default-base';
import { sha256Hex, writeReceipt } from './egress-receipt';
import { expandModelAlias, modelFamily, type ModelFamily } from './outside-voice-runner';

/** Who sends and on whose consent: replaces the outside-voice receipt for a caller with its own sink (lib/autoplan-shadow.ts). */
export interface ApiReceipt { sink: string; consent: string; payloadClass?: string }
export interface ApiCallRequest { model: string; prompt: string; timeoutMs: number; env?: Record<string, string | undefined>; signal?: AbortSignal; maxTokens?: number; receipt?: ApiReceipt }
export type ApiProvider = 'openai' | 'anthropic' | 'google' | 'mistral';
export interface ApiUsage { input_tokens?: number; output_tokens?: number }
/** `truncated`: the provider stopped at the output token limit (Anthropic `max_tokens`, OpenAI and Mistral `length`), so the text is cut off; `stop_reason`: the provider's stop or finish reason when it sent one. */
export interface ApiCallResult { text: string; model: string; usage: ApiUsage; provider: ApiProvider; status: number; truncated: boolean; stop_reason?: string }

/** Anthropic requires max_tokens; a full review needs more than 8192. `run` sends this to OpenAI too, where reasoning tokens count toward it. */
export const DEFAULT_MAX_TOKENS = 16_384;
/** The api runner's default time limit: five minutes, or about 40 ms per output token the call may write. */
export const apiTimeoutMs = (maxTokens?: number): number => Math.max(300_000, (maxTokens ?? DEFAULT_MAX_TOKENS) * 40);

export const API_FAMILIES: readonly ModelFamily[] = ['openai', 'anthropic', 'google', 'mistral'];
const GOOGLE_MODEL_ID_RE = /^[A-Za-z0-9._-]+$/;

export function apiKeyFor(family: ModelFamily, env: Record<string, string | undefined> = process.env): { key: string; provider: ApiProvider } | undefined {
  if (family === 'openai' && env.OPENAI_API_KEY) return { key: env.OPENAI_API_KEY, provider: 'openai' };
  if (family === 'anthropic' && env.ANTHROPIC_API_KEY) return { key: env.ANTHROPIC_API_KEY, provider: 'anthropic' };
  if (family === 'google') {
    const key = env.GEMINI_API_KEY || env.GOOGLE_API_KEY;
    if (key) return { key, provider: 'google' };
  }
  if (family === 'mistral' && env.MISTRAL_API_KEY) return { key: env.MISTRAL_API_KEY, provider: 'mistral' };
  return undefined;
}

/** The environment variable(s) that enable a family's API transport, or undefined for a family with no adapter. */
export function apiKeyName(family: ModelFamily): string | undefined {
  if (family === 'anthropic') return 'ANTHROPIC_API_KEY';
  if (family === 'openai') return 'OPENAI_API_KEY';
  if (family === 'google') return 'GEMINI_API_KEY or GOOGLE_API_KEY';
  if (family === 'mistral') return 'MISTRAL_API_KEY';
  return undefined;
}

function redactSecret(msg: string, secret: string): string {
  return secret ? msg.split(secret).join('[REDACTED]') : msg;
}

function receipted(url: string, body: string, provider: string, req: ApiCallRequest): void {
  const receipt = req.receipt;
  try {
    writeReceipt({
      env: req.env,
      sink: receipt?.sink ?? 'outside-voice-api', host: new URL(url).host, payloadClass: receipt?.payloadClass ?? 'review-prompt', bytes: Buffer.byteLength(body), sha256: sha256Hex(body),
      consent: receipt?.consent ?? `user ran gstack-outside-voice --runner api (${provider.toUpperCase()}_API_KEY configured)`,
    });
  } catch (err) {
    process.stderr.write(`[outside-voice] egress receipt could not be written (${(err as Error).message}); proceeding (fail-open)\n`);
  }
}

async function post(url: string, headers: Record<string, string>, body: string, req: ApiCallRequest, provider: string): Promise<{ status: number; json: any }> {
  receipted(url, body, provider, req);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`timeout after ${req.timeoutMs} ms`)), req.timeoutMs);
  req.signal?.addEventListener('abort', () => controller.abort(req.signal!.reason), { once: true });
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body, signal: controller.signal });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { json = { raw: text }; }
    return { status: res.status, json };
  } finally { clearTimeout(timer); }
}

/** One call; throws with the provider's error text on a non-2xx status. */
export async function callModel(req: ApiCallRequest): Promise<ApiCallResult> {
  const env = req.env ?? process.env;
  if (isOfflineEnv(env)) throw new Error('GSTACK_OFFLINE=1 disables network API calls');
  const expanded = expandModelAlias(req.model);
  const family = modelFamily(expanded);
  const auth = apiKeyFor(family, env);
  if (!auth) throw new Error(`no API key for model family ${family} (set ${apiKeyName(family) ?? 'OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY or MISTRAL_API_KEY and name a model from that family'})`);
  const model = expanded.includes('/') ? expanded.slice(expanded.indexOf('/') + 1) : expanded;
  if (auth.provider === 'google') {
    if (!GOOGLE_MODEL_ID_RE.test(model)) throw new Error(`google model id ${JSON.stringify(model)} contains invalid characters`);
    const base = (env.GEMINI_BASE_URL ?? 'https://generativelanguage.googleapis.com').replace(/\/$/, '');
    const body = JSON.stringify({ contents: [{ role: 'user', parts: [{ text: req.prompt }] }], generationConfig: { maxOutputTokens: req.maxTokens ?? DEFAULT_MAX_TOKENS } });
    const { status, json } = await post(`${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`, { 'x-goog-api-key': auth.key }, body, req, 'google');
    if (status < 200 || status >= 300) throw new Error(redactSecret(`google ${status}: ${json?.error?.message ?? json?.raw ?? JSON.stringify(json)}`, auth.key));
    const parts = json?.candidates?.[0]?.content?.parts;
    const text = Array.isArray(parts) ? parts.filter((p: any) => p?.thought !== true && typeof p?.text === 'string').map((p: any) => p.text).join('\n') : '';
    const finish = typeof json?.candidates?.[0]?.finishReason === 'string' ? json.candidates[0].finishReason : undefined;
    const u = json?.usageMetadata;
    const candTok = typeof u?.candidatesTokenCount === 'number' ? u.candidatesTokenCount : undefined;
    const thoughtTok = typeof u?.thoughtsTokenCount === 'number' ? u.thoughtsTokenCount : 0;
    const outTok = candTok !== undefined ? candTok + thoughtTok : (thoughtTok > 0 ? thoughtTok : undefined);
    const rawVer = typeof json?.modelVersion === 'string' ? json.modelVersion.trim().replace(/^models\//i, '') : '';
    const resolvedModel = rawVer && modelFamily(rawVer) !== 'unknown' ? rawVer : model;
    return { text, model: resolvedModel, usage: { input_tokens: typeof u?.promptTokenCount === 'number' ? u.promptTokenCount : undefined, output_tokens: outTok }, provider: 'google', status, truncated: finish === 'MAX_TOKENS', ...(finish ? { stop_reason: finish } : {}) };
  }
  if (auth.provider === 'anthropic') {
    const base = (env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com').replace(/\/$/, '');
    const body = JSON.stringify({ model, max_tokens: req.maxTokens ?? DEFAULT_MAX_TOKENS, messages: [{ role: 'user', content: req.prompt }] });
    const { status, json } = await post(`${base}/v1/messages`, { 'x-api-key': auth.key, 'anthropic-version': '2023-06-01' }, body, req, 'anthropic');
    if (status < 200 || status >= 300) throw new Error(`anthropic ${status}: ${json?.error?.message ?? json?.raw ?? JSON.stringify(json)}`);
    const text = Array.isArray(json?.content) ? json.content.filter((c: any) => c?.type === 'text').map((c: any) => c.text).join('\n') : '';
    const stop = typeof json?.stop_reason === 'string' ? json.stop_reason : undefined;
    return { text, model: typeof json?.model === 'string' ? json.model : model, usage: { input_tokens: json?.usage?.input_tokens, output_tokens: json?.usage?.output_tokens }, provider: 'anthropic', status, truncated: stop === 'max_tokens', ...(stop ? { stop_reason: stop } : {}) };
  }
  if (auth.provider === 'mistral') {
    const base = (env.MISTRAL_BASE_URL ?? 'https://api.mistral.ai/v1').replace(/\/$/, '');
    const body = JSON.stringify({ model, messages: [{ role: 'user', content: req.prompt }], ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}) });
    const { status, json } = await post(`${base}/chat/completions`, { authorization: `Bearer ${auth.key}` }, body, req, 'mistral');
    if (status < 200 || status >= 300) throw new Error(redactSecret(`mistral ${status}: ${json?.message ?? json?.error?.message ?? json?.detail ?? json?.raw ?? JSON.stringify(json)}`, auth.key));
    // Reasoning models (Magistral) return content as chunks; keep the text chunks, drop the thinking ones.
    const content = json?.choices?.[0]?.message?.content;
    const text = typeof content === 'string' ? content : Array.isArray(content) ? content.filter((c: any) => c?.type === 'text' && typeof c?.text === 'string').map((c: any) => c.text).join('\n') : '';
    const finish = json?.choices?.[0]?.finish_reason;
    return { text, model: typeof json?.model === 'string' ? json.model : model, usage: { input_tokens: json?.usage?.prompt_tokens, output_tokens: json?.usage?.completion_tokens }, provider: 'mistral', status, truncated: finish === 'length', ...(typeof finish === 'string' ? { stop_reason: finish } : {}) };
  }
  const base = (env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/$/, '');
  const body = JSON.stringify({ model, messages: [{ role: 'user', content: req.prompt }], ...(req.maxTokens ? { max_completion_tokens: req.maxTokens } : {}) });
  const { status, json } = await post(`${base}/chat/completions`, { authorization: `Bearer ${auth.key}` }, body, req, 'openai');
  if (status < 200 || status >= 300) throw new Error(`openai ${status}: ${json?.error?.message ?? json?.raw ?? JSON.stringify(json)}`);
  const content = json?.choices?.[0]?.message?.content;
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map((c: any) => c?.text ?? '').join('\n') : '';
  const finish = json?.choices?.[0]?.finish_reason;
  return { text, model: typeof json?.model === 'string' ? json.model : model, usage: { input_tokens: json?.usage?.prompt_tokens, output_tokens: json?.usage?.completion_tokens }, provider: 'openai', status, truncated: finish === 'length', ...(typeof finish === 'string' ? { stop_reason: finish } : {}) };
}
