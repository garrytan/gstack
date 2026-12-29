import { appendFileSync, writeFileSync } from 'node:fs';
import roster from '../lib/eval-frontier.json';
import type { EvalSeat } from '../lib/eval-frontier';

const providers = ['anthropic', 'openai', 'google'] as const;
type Provider = typeof providers[number];
type Catalog = { provider: Provider; ids: string[] };
type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

const patterns: Record<EvalSeat, RegExp> = {
  'anthropic/opus': /^claude-opus-(\d{1,2})(?:-(\d{1,2}))?$/,
  'anthropic/sonnet': /^claude-sonnet-(\d{1,2})(?:-(\d{1,2}))?$/,
  'anthropic/haiku': /^claude-haiku-(\d{1,2})(?:-(\d{1,2}))?$/,
  'anthropic/fable': /^claude-fable-(\d{1,2})(?:-(\d{1,2}))?$/,
  'openai/frontier': /^gpt-(\d{1,2})(?:\.(\d{1,2}))?-astra$/,
  'google/frontier': /^gemini-(\d{1,2})(?:\.(\d{1,2}))?-neon$/,
  'google/judge': /^gemini-(\d{1,2})(?:\.(\d{1,2}))?-carbon$/,
};

// Every other name of the form provider-version-family is a family nobody has looked at yet.
// A bare OpenAI name such as gpt-7 counts only above the Astra pin.
const known: Record<Provider, { id: RegExp; names: string[] }> = {
  anthropic: { id: /^claude-([a-z]{1,24})-\d{1,2}(?:-\d{1,2})?(?:-20\d{6})?$/, names: ['opus', 'sonnet', 'haiku', 'fable'] },
  openai: { id: /^gpt-\d{1,2}(?:\.\d{1,2})?-([a-z]{1,24})$/, names: ['astra', 'sol', 'luna', 'terra', 'pro', 'mini', 'nano', 'codex'] },
  google: { id: /^gemini-(?:\d{1,2}(?:\.\d{1,2})?-)?([a-z]{1,24})(?:-preview)?$/, names: ['neon', 'carbon', 'argon', 'hydrogen', 'helium', 'flash', 'pro', 'live', 'transcribe'] },
};

export function newFamilies(catalogs: Catalog[]): string[] {
  const astra = version(patterns['openai/frontier'].exec(roster.models['openai/frontier'])!);
  return catalogs.flatMap(({ provider, ids }) => ids.filter(id => {
    const name = known[provider].id.exec(id)?.[1];
    if (name) return !known[provider].names.includes(name);
    const bare = provider === 'openai' && /^gpt-(\d{1,2})(?:\.(\d{1,2}))?$/.exec(id);
    return bare && version(bare) > astra;
  })).sort();
}

function version(match: RegExpExecArray): number {
  return Number(match[1]) * 100 + Number(match[2] ?? 0);
}

export function propose(catalogs: Catalog[]) {
  const models = { ...roster.models };
  const warnings: string[] = [];
  const seats = Object.keys(patterns) as EvalSeat[];
  for (const seat of seats) {
    const ids = catalogs.find(c => seat.startsWith(`${c.provider}/`))?.ids ?? [];
    const pattern = patterns[seat];
    const pinned = pattern.exec(models[seat]);
    if (!pinned) throw new Error(`Unrecognized pin: ${seat}`);
    let best = version(pinned);
    for (const id of ids) {
      const match = pattern.exec(id);
      if (match && version(match) > best) {
        best = version(match);
        models[seat] = id;
      }
    }
    if (!ids.includes(models[seat])) warnings.push(`${seat}: no current or newer exact ID listed`);
  }
  const astra = version(patterns['openai/frontier'].exec(roster.models['openai/frontier'])!);
  for (const id of catalogs.find(c => c.provider === 'openai')?.ids ?? []) {
    const match = /^gpt-(\d{1,2})(?:\.(\d{1,2}))?(?:-([a-z]{1,24}))?$/.exec(id);
    if (match && version(match) > astra && !['astra', 'sol', 'luna', 'terra'].includes(match[3] ?? '')) {
      warnings.push(`Review new OpenAI family manually: ${id}`);
    }
  }
  const seen: string[] = roster.unplaced;
  const added = newFamilies(catalogs).filter(id => !seen.includes(id));
  for (const id of added) warnings.push(`New model family without an eval seat: ${id}`);
  return { models, unplaced: [...seen, ...added], warnings, changed: added.length > 0 || seats.some(seat => models[seat] !== roster.models[seat]) };
}

export async function listModels(provider: Provider, env: NodeJS.ProcessEnv, get: Fetcher): Promise<Catalog> {
  const endpoints = {
    anthropic: 'https://api.anthropic.com/v1/models?limit=100',
    openai: 'https://api.openai.com/v1/models',
    google: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000',
  };
  const key = { anthropic: env.ANTHROPIC_API_KEY, openai: env.OPENAI_API_KEY, google: env.GEMINI_API_KEY }[provider];
  if (!key) throw new Error('missing key');
  const headers: Record<string, string> = provider === 'anthropic' ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
    : provider === 'google' ? { 'x-goog-api-key': key } : { authorization: `Bearer ${key}` };
  const ids: string[] = [];
  const url = new URL(endpoints[provider]);
  for (let page = 0; page < 10; page++) {
    const response = await get(url.href, { headers, signal: AbortSignal.timeout(15_000), redirect: 'error' });
    if (!response.ok) throw new Error('unavailable');
    const body = await response.json();
    const rows = provider === 'google' ? body.models : body.data;
    if (!Array.isArray(rows) || !rows.length) throw new Error('missing list');
    for (const row of rows) {
      const id = provider === 'google' ? row?.name?.replace(/^models\//, '') : row?.id;
      if (typeof id === 'string' && /^[a-z0-9.-]{1,80}$/.test(id)) ids.push(id);
    }
    const cursor = provider === 'google' ? body.nextPageToken : body.has_more ? body.last_id : undefined;
    if (!cursor && !body.has_more && ids.length) return { provider, ids };
    if (typeof cursor !== 'string' || !cursor) throw new Error('invalid cursor');
    url.searchParams.set(provider === 'google' ? 'pageToken' : 'after_id', cursor);
  }
  throw new Error('incomplete catalog');
}

export async function checkFrontier(env: NodeJS.ProcessEnv, get: Fetcher = fetch) {
  const results = await Promise.allSettled(providers.map(provider => listModels(provider, env, get)));
  const result = propose(results.flatMap(r => r.status === 'fulfilled' ? [r.value] : []));
  for (const [i, r] of results.entries()) {
    if (r.status === 'rejected') result.warnings.push(`${providers[i]}: model list unavailable; pins retained`);
  }
  return result;
}

if (import.meta.main) {
  const result = await checkFrontier(process.env);
  const report = JSON.stringify(result, null, 2);
  console.log(report);
  for (const warning of result.warnings) console.log(`::warning::${warning}`);
  if (process.env.MODEL_FRONTIER_REPORT) writeFileSync(process.env.MODEL_FRONTIER_REPORT, report + '\n');
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Eval model lists\n\`\`\`json\n${report}\n\`\`\`\n`);
  if (result.changed && process.env.GITHUB_OUTPUT) {
    const proposal = { checked: new Date().toISOString().slice(0, 10), models: result.models, unplaced: result.unplaced };
    appendFileSync(process.env.GITHUB_OUTPUT, `proposal=${JSON.stringify(proposal)}\n`);
  }
}
