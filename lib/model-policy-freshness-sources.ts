import { createHash } from 'node:crypto';
import { marked, type Tokens } from 'marked';

export const FRESHNESS_SOURCES = [
  { id: 'anthropic-models', url: 'https://platform.claude.com/docs/en/models/overview.md' },
  { id: 'anthropic-lifecycle', url: 'https://platform.claude.com/docs/en/about-claude/model-deprecations.md' },
  { id: 'openai-models', url: 'https://developers.openai.com/api/docs/models.md' },
  { id: 'openai-lifecycle', url: 'https://developers.openai.com/api/docs/deprecations.md' },
] as const;
export type SourceId = typeof FRESHNESS_SOURCES[number]['id'];
export const FRESHNESS_BOUNDS = { responseMs: 30_000, responseBytes: 2 * 1024 * 1024, redirects: 3, checkMs: 180_000, publicationMs: 60_000, issueBytes: 60_000 } as const;
export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;
export type LifecycleRow = { modelId: string; state: 'active' | 'legacy' | 'deprecated' | 'removed'; deadline: string | null; supportFloor: string | null };
export type ParsedSource = { recommendations?: { frontier: string; smart: string }; lineup?: string[]; lifecycle?: LifecycleRow[] };
export type SourceReceipt = { id: SourceId; url: string; finalUrl: string; sha256: string; bytes: number; parsed: ParsedSource };
export type SourceResult = { id: SourceId; receipt: SourceReceipt; error?: never } | { id: SourceId; error: string; receipt?: never };
export const sha256 = (text: string | Uint8Array): string => createHash('sha256').update(text).digest('hex');

export async function withinDeadline<T>(task: Promise<T>, milliseconds: number, controller?: AbortController): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { controller?.abort(); reject(new Error('deadline-exceeded')); }, milliseconds);
  });
  try { return await Promise.race([task, expiry]); } finally { clearTimeout(timer!); }
}

function allowedUrl(value: string): boolean {
  return FRESHNESS_SOURCES.some(source => source.url === value)
    || value === 'https://developers.openai.com/api/docs/deprecations';
}

export async function readBoundedResponse(response: Response): Promise<Uint8Array> {
  if (Number(response.headers.get('content-length')) > FRESHNESS_BOUNDS.responseBytes) {
    await response.body?.cancel(); throw new Error('response-too-large');
  }
  if (!response.body) throw new Error('empty-response');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.length;
      if (bytes > FRESHNESS_BOUNDS.responseBytes) throw new Error('response-too-large');
      chunks.push(chunk.value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const data = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.length; }
  return data;
}

export async function fetchOfficialSource(id: SourceId, fetcher: Fetcher = fetch, parentSignal?: AbortSignal): Promise<{ text: string; finalUrl: string; bytes: number }> {
  const source = FRESHNESS_SOURCES.find(source => source.id === id)!;
  const controller = new AbortController();
  const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal;
  const task = async () => {
    let url: string = source.url;
    for (let redirects = 0; ; redirects++) {
      if (!allowedUrl(url)) throw new Error('redirect-not-allowlisted');
      const response = await fetcher(url, { redirect: 'manual', signal, headers: { Accept: 'text/markdown, text/plain' } });
      if (response.status >= 300 && response.status <= 399) {
        await response.body?.cancel();
        if (redirects >= FRESHNESS_BOUNDS.redirects) throw new Error('redirect-limit');
        const location = response.headers.get('location');
        if (!location) throw new Error('redirect-without-location');
        url = new URL(location, url).href;
        continue;
      }
      if (!response.ok) { await response.body?.cancel(); throw new Error(`http-${response.status}`); }
      const data = await readBoundedResponse(response);
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(data), finalUrl: url, bytes: data.length };
    }
  };
  return withinDeadline(task(), FRESHNESS_BOUNDS.responseMs, controller);
}

function section(text: string, titles: string | readonly string[]): string {
  const accepted = typeof titles === 'string' ? [titles] : titles;
  const tokens = marked.lexer(text);
  const matches = tokens.reduce<number[]>((indices, token, index) => (
    token.type === 'heading' && accepted.includes(token.text) ? [...indices, index] : indices
  ), []);
  if (matches.length !== 1) throw new Error(`missing-or-ambiguous-section:${accepted.join(' / ')}`);
  const start = matches[0];
  const heading = tokens[start] as { depth: number };
  const end = tokens.findIndex((token, index) => index > start && token.type === 'heading' && token.depth <= heading.depth);
  return tokens.slice(start + 1, end < 0 ? undefined : end).map(token => token.raw).join('');
}

function introParagraphs(text: string, title: string): string {
  const tokens = marked.lexer(text);
  const matches = tokens.reduce<number[]>((indices, token, index) => (
    token.type === 'heading' && token.text === title ? [...indices, index] : indices
  ), []);
  if (matches.length !== 1) throw new Error(`missing-or-ambiguous-section:${title}`);
  const start = matches[0];
  const end = tokens.findIndex((token, index) => index > start && token.type === 'heading');
  return tokens.slice(start + 1, end < 0 ? undefined : end)
    .filter(token => token.type === 'paragraph')
    .map(token => token.raw)
    .join('\n');
}

function tables(text: string): string[][][] {
  return marked.lexer(text).flatMap(token => {
    if (token.type !== 'table') return [];
    const table = token as Tokens.Table;
    return [[table.header.map(cell => cell.text), ...table.rows.map(row => row.map(cell => cell.text))]];
  });
}

function modelId(text: string): string {
  const id = text.replace(/^`|`$/g, '').trim();
  if (!/^[a-z][a-z0-9.-]{0,119}$/.test(id)) throw new Error('invalid-model-id');
  return id;
}

export function lifecycleDate(value: string): string | null {
  if (/^(N\/A|To be announced|-)$/i.test(value.trim())) return null;
  const normalized = value.trim().replace(/\p{Dash_Punctuation}/gu, '-');
  if (/^\d{4}-\d\d-\d\d$/.test(normalized)) {
    const date = new Date(`${normalized}T00:00:00.000Z`);
    if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== normalized) throw new Error('malformed-lifecycle-date');
    return normalized;
  }
  const match = /^(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?) (\d{1,2}), (\d{4})$/.exec(value.trim());
  if (!match) throw new Error('malformed-lifecycle-date');
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(match[1].slice(0, 3));
  const date = new Date(Date.UTC(Number(match[3]), month, Number(match[2])));
  if (date.getUTCMonth() !== month || date.getUTCDate() !== Number(match[2])) throw new Error('malformed-lifecycle-date');
  return date.toISOString().slice(0, 10);
}

function anthropicModels(text: string): ParsedSource {
  const compare = section(text, ['Latest models', 'Compare models']);
  const table = tables(compare).find(table => table[0][0] === 'Feature');
  if (!table || table[0].length < 3) throw new Error('missing-comparison-table');
  const ids = table.find(row => row[0] === 'Claude API ID')?.slice(1).map(modelId);
  const pages = table.find(row => row[0] === 'Model page')?.slice(1);
  if (!ids || !pages || ids.length !== pages.length) throw new Error('missing-api-id-row');
  if (new Set(ids).size !== ids.length || !pages.every(page => /\]\(https:\/\/platform\.claude\.com\/docs\/en\/models\/[a-z0-9-]+\/overview\)/.test(page))) throw new Error('ambiguous-comparison-models');
  const prose = marked.lexer(compare).filter(token => token.type === 'paragraph').map(token => token.raw).join('\n');
  const smartLinks = [...prose.matchAll(/start with \[[^\]]+\]\(([^)]+)\) for most workloads/gi)];
  const frontierLinks = [...prose.matchAll(/Use \[[^\]]+\]\(([^)]+)\) for demanding reasoning/gi)];
  if (smartLinks.length !== 1 || frontierLinks.length !== 1) throw new Error('unrecognized-recommendation-structure');
  const smart = smartLinks[0][1];
  const frontier = frontierLinks[0][1];
  const resolve = (url?: string): string => {
    const index = pages.findIndex(page => /\]\(([^)]+)\)/.exec(page)?.[1] === url);
    if (!url || index < 0) throw new Error('unrecognized-recommendation-structure');
    return ids[index];
  };
  return { recommendations: { frontier: resolve(frontier), smart: resolve(smart) }, lineup: ids };
}

function openaiModels(text: string): ParsedSource {
  const intro = introParagraphs(text, 'Models');
  const featured = section(text, 'Featured models');
  const featuredLinks = [...featured.matchAll(/^- \[[^\]]+\]\(\/api\/docs\/models\/([a-z0-9.-]+?)(?:\.md)?\): (.+)$/gm)];
  if (!featuredLinks.length) throw new Error('unrecognized-recommendation-structure');
  const featuredIds = featuredLinks.map(link => modelId(link[1]));
  const catalog = section(text, 'Browse our full catalog of models');
  const lineup = [...catalog.matchAll(/^- \[[^\]]+\]\(\/api\/docs\/models\/([a-z0-9.-]+?)(?:\.md)?\): /gm)].map(match => modelId(match[1]));
  if (!lineup.length) throw new Error('missing-model-catalog');
  const introFrontier = [...intro.matchAll(/(?:^|[.!?]\s+|If you['’]re not sure where to start,\s+)use \[[^\]]+\]\(\/api\/docs\/models\/([a-z0-9.-]+?)(?:\.md)?\), our flagship model for complex reasoning and coding\b/gim)];
  const introSmart = [...intro.matchAll(/(?:^|[.!?]\s+)choose \[[^\]]+\]\(\/api\/docs\/models\/([a-z0-9.-]+?)(?:\.md)?\) to balance intelligence and cost\b/gim)];
  const bulletFrontier = featuredLinks.filter(link => /^Start here for complex reasoning and coding\.$/i.test(link[2]));
  const bulletSmart = featuredLinks.filter(link => /^Balance intelligence and cost\.$/i.test(link[2]));
  const hasIntro = introFrontier.length > 0 || introSmart.length > 0;
  const hasBullet = bulletFrontier.length > 0 || bulletSmart.length > 0;
  if (hasIntro === hasBullet) throw new Error('unrecognized-recommendation-structure');
  const frontierMatches = hasIntro ? introFrontier : bulletFrontier;
  const smartMatches = hasIntro ? introSmart : bulletSmart;
  if (frontierMatches.length !== 1 || smartMatches.length !== 1) throw new Error('unrecognized-recommendation-structure');
  const recommendations = { frontier: modelId(frontierMatches[0][1]), smart: modelId(smartMatches[0][1]) };
  if (!Object.values(recommendations).every(id => featuredIds.includes(id) && lineup.includes(id))) throw new Error('recommendation-not-in-catalog');
  return { recommendations, lineup };
}

function anthropicLifecycle(text: string): ParsedSource {
  const table = tables(section(text, 'Model status')).find(table => table[0][0] === 'API model name');
  if (!table || table[0].join('|') !== 'API model name|Current state|Deprecated|Tentative retirement date' || table.length < 2) throw new Error('missing-lifecycle-table');
  const lifecycle = table.slice(1).map(row => {
    const states: Record<string, LifecycleRow['state']> = { Active: 'active', Legacy: 'legacy', Deprecated: 'deprecated', Retired: 'removed' };
    const state = states[row[1]];
    if (!state || row.length !== 4) throw new Error('unrecognized-lifecycle-state');
    lifecycleDate(row[2]);
    const floor = row[3].startsWith('Not sooner than ');
    const date = lifecycleDate(row[3].replace(/^Not sooner than /, ''));
    if (floor && (state === 'deprecated' || state === 'removed')) throw new Error('contradictory-lifecycle-floor');
    return { modelId: modelId(row[0]), state, deadline: floor ? null : date, supportFloor: floor ? date : null };
  });
  return { lifecycle };
}

const OPENAI_LEGACY_MODEL_COL1 = /^(?:Model (?:\/ system|family \/ snapshot|snapshot)|Deprecated model|Legacy model)$/;
const OPENAI_MODEL_DEPRECATION_COL1 = /^(?:Model (?:\/ system|family \/ snapshot|snapshot)|Deprecated model|Legacy model|Affected model(?: or feature)?)$/;
const OPENAI_REPLACEMENT_COL2 = /^(?:Listed replacement|Recommended replacement|Substitute model)$/;
const OPENAI_LEADING_ANCHOR = /^(?:<a\s+id="[a-z0-9][a-z0-9._:-]*"><\/a>\s*)+/i;
const OPENAI_NON_MODEL_DEPRECATION_ROW = /^(?:Videos API|Assistants API|Evals API\b|Agent Builder$|OpenAI-Beta: |New fine-tuning training on |Fine-tuning on |Self-serve fine-tuning API and dashboard$)/;
const OPENAI_LIFECYCLE_STATES: Record<string, LifecycleRow['state']> = { Deprecated: 'deprecated', Shutdown: 'removed', Retired: 'removed' };
const LIFECYCLE_STATE_RANK: Record<LifecycleRow['state'], number> = { active: 0, legacy: 1, deprecated: 2, removed: 3 };

function parseOpenaiShutdownDate(rawCell: string): { date: string; floor: boolean } {
  const unbolded = rawCell.trim().replace(/^\*\*([^*]+)\*\*(.*)$/, '$1$2').trim();
  const earliestPrefix = /^at earliest\s+(.+)$/i.exec(unbolded);
  const earliestSuffix = /^(.+?)\s+Earliest estimate$/i.exec(unbolded);
  const floor = Boolean(earliestPrefix || earliestSuffix);
  const dateText = (earliestPrefix?.[1] ?? earliestSuffix?.[1] ?? unbolded).replace(/^\*\*([^*]+)\*\*$/, '$1').trim();
  const date = lifecycleDate(dateText);
  if (!date) throw new Error('missing-shutdown-date');
  return { date, floor };
}

function openaiModelTableSchema(table: string[][]): { statusColumn: number } {
  const header = table[0];
  if (header.length < 3 || table.length < 2) throw new Error('missing-deprecation-tables');
  const statusColumns = header.reduce<number[]>((indices, col, index) => (index >= 2 && col === 'Status' ? [...indices, index] : indices), []);
  if (statusColumns.length > 1) throw new Error('missing-deprecation-tables');
  const statusColumn = statusColumns[0] ?? -1;
  if (header[1] === 'Affected model') {
    if (statusColumn < 0 || header.length < 4) throw new Error('missing-deprecation-tables');
    return { statusColumn };
  }
  if (header[1] === 'Affected model or feature') {
    if (statusColumn >= 0 && header.length >= 4) return { statusColumn };
    if (statusColumn < 0 && OPENAI_REPLACEMENT_COL2.test(header[2])) return { statusColumn: -1 };
    throw new Error('missing-deprecation-tables');
  }
  if (OPENAI_LEGACY_MODEL_COL1.test(header[1]) && header.length === 3 && statusColumn < 0) return { statusColumn: -1 };
  throw new Error('missing-deprecation-tables');
}

function extractBacktickedList(raw: string): string[] | null {
  const parts = raw.split(',').map(part => part.trim());
  if (!parts.length || parts.some(part => !/^`([a-z0-9.-]+)`$/.test(part))) return null;
  return parts.map(part => modelId(part.slice(1, -1)));
}

function extractOpenaiModelIds(cell: string): string[] {
  const base = cell.replace(/\s+Historical price\b.*$/, '').trim();
  const listIds = extractBacktickedList(base);
  if (listIds) return listIds;
  const namedGroup = /^[A-Za-z0-9 .-]+\(([^()]+)\)$/.exec(base);
  if (namedGroup) {
    const groupIds = extractBacktickedList(namedGroup[1]);
    if (groupIds) return groupIds;
    throw new Error('unrecognized-deprecated-model-cell');
  }
  const annotated = /^`([a-z0-9.-]+)`\s+\(([^()]+)\)$/.exec(base);
  if (annotated) {
    const note = annotated[2].trim();
    const extraIds = [...note.matchAll(/`([a-z0-9.-]+)`/g)].map(match => modelId(match[1]));
    if (extraIds.length > 0) {
      if (!/^including\s+`[a-z0-9.-]+`(?:\s*(?:,\s*(?:and\s+)?|\s+and\s+)`[a-z0-9.-]+`)*(?:,\s*which\s+point(?:s)?\s+to\s+this\s+snapshot)?$/i.test(note)) {
        throw new Error('unrecognized-deprecated-model-cell');
      }
      return [modelId(annotated[1]), ...extraIds];
    }
    if (/\b(?:(?:gpt|tts|whisper|dall-e|sora|text|code|codex|chatgpt|computer-use|babbage|davinci|ada|curie|ft)-[a-z0-9.-]+|o[1-9](?:-[a-z0-9.-]+)?)\b/i.test(note)) {
      throw new Error('unrecognized-deprecated-model-cell');
    }
    return [modelId(annotated[1])];
  }
  throw new Error('unrecognized-deprecated-model-cell');
}

function mergeLifecycleRows(rows: LifecycleRow[]): LifecycleRow[] {
  const merged = new Map<string, LifecycleRow>();
  for (const row of rows) {
    const existing = merged.get(row.modelId);
    if (!existing) { merged.set(row.modelId, { ...row }); continue; }
    if (LIFECYCLE_STATE_RANK[row.state] > LIFECYCLE_STATE_RANK[existing.state]) existing.state = row.state;
    if (row.deadline && (!existing.deadline || row.deadline < existing.deadline)) existing.deadline = row.deadline;
    if (existing.deadline) existing.supportFloor = null;
    else if (row.supportFloor && (!existing.supportFloor || row.supportFloor < existing.supportFloor)) existing.supportFloor = row.supportFloor;
  }
  return [...merged.values()];
}

function parseOpenaiModelTable(table: string[][]): LifecycleRow[] {
  const { statusColumn } = openaiModelTableSchema(table);
  const rows = table.slice(1).flatMap(row => {
    const cell = row[1].trim().replace(OPENAI_LEADING_ANCHOR, '').trim();
    if (OPENAI_NON_MODEL_DEPRECATION_ROW.test(cell) || cell.startsWith('`/')) return [];
    const state: LifecycleRow['state'] | undefined = statusColumn >= 0 ? OPENAI_LIFECYCLE_STATES[row[statusColumn]?.trim() ?? ''] : 'deprecated';
    if (!state) throw new Error('unrecognized-lifecycle-state');
    const { date, floor } = parseOpenaiShutdownDate(row[0]);
    if (floor && state === 'removed') throw new Error('contradictory-lifecycle-floor');
    const ids = extractOpenaiModelIds(cell);
    return ids.map(id => ({ modelId: id, state, deadline: floor ? null : date, supportFloor: floor ? date : null }));
  });
  if (table[0][1] === 'Affected model' && rows.length === 0) throw new Error('missing-deprecation-tables');
  return rows;
}

function openaiLifecycle(text: string): ParsedSource {
  const upcoming = section(text, 'Upcoming deprecations');
  const isModelHeader = (table: string[][]): boolean => table[0][0] === 'Shutdown date' && OPENAI_MODEL_DEPRECATION_COL1.test(table[0][1] ?? '');
  const upcomingTables = tables(upcoming);
  const upcomingModelTables = upcomingTables.filter(isModelHeader);
  const pastTables = marked.lexer(text).some(token => token.type === 'heading' && token.text === 'Past deprecations')
    ? tables(section(text, 'Past deprecations'))
    : [];
  const modelTables = tables(text).filter(isModelHeader);
  if (
    !upcoming
    || !upcomingModelTables.length
    || !upcomingTables.every(isModelHeader)
    || (pastTables.length > 0 && !pastTables.some(isModelHeader))
  ) throw new Error('missing-deprecation-tables');
  const lifecycle = mergeLifecycleRows(modelTables.flatMap(parseOpenaiModelTable));
  if (!lifecycle.length) throw new Error('missing-deprecation-tables');
  return { lifecycle };
}

export function parseOfficialSource(id: SourceId, text: string): ParsedSource {
  if (new TextEncoder().encode(text).length > FRESHNESS_BOUNDS.responseBytes) throw new Error('response-too-large');
  const parsers = { 'anthropic-models': anthropicModels, 'anthropic-lifecycle': anthropicLifecycle, 'openai-models': openaiModels, 'openai-lifecycle': openaiLifecycle };
  return parsers[id](text);
}

export function parseOfficialSourceBounded(id: SourceId, text: string, signal: AbortSignal, createWorker: () => Worker = () => new Worker(new URL('./model-policy-freshness-parser-worker.ts', import.meta.url).href)): Promise<ParsedSource> {
  if (signal.aborted) return Promise.reject(new Error('deadline-exceeded'));
  return new Promise((resolve, reject) => {
    const worker = createWorker();
    const cleanup = () => { signal.removeEventListener('abort', abort); worker.terminate(); };
    const abort = () => { cleanup(); reject(new Error('deadline-exceeded')); };
    signal.addEventListener('abort', abort, { once: true });
    worker.onmessage = (event: MessageEvent<{ ok: boolean; parsed: ParsedSource; error: string }>) => {
      cleanup();
      if (event.data.ok) resolve(event.data.parsed); else reject(new Error(event.data.error));
    };
    worker.onerror = () => { cleanup(); reject(new Error('parser-worker-unavailable')); };
    try { worker.postMessage({ id, text }); } catch { cleanup(); reject(new Error('parser-worker-unavailable')); }
  });
}

export async function collectFreshnessSources(fetcher: Fetcher = fetch, createWorker?: () => Worker): Promise<SourceResult[]> {
  const controller = new AbortController();
  const completed: Partial<Record<SourceId, SourceResult>> = {};
  const tasks = Promise.all(FRESHNESS_SOURCES.map(async source => {
    let result: SourceResult;
    try {
      const fetched = await fetchOfficialSource(source.id, fetcher, controller.signal);
      const parsed = await parseOfficialSourceBounded(source.id, fetched.text, controller.signal, createWorker);
      result = { id: source.id, receipt: { id: source.id, url: source.url, finalUrl: fetched.finalUrl, sha256: sha256(fetched.text), bytes: fetched.bytes, parsed } };
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'source-unavailable';
      result = { id: source.id, error: /^[a-z0-9: /.-]{1,160}$/i.test(reason) ? reason : 'source-unavailable' };
    }
    completed[source.id] = result;
    return result;
  }));
  try { return await withinDeadline(tasks, FRESHNESS_BOUNDS.checkMs, controller); }
  catch { return FRESHNESS_SOURCES.map(source => completed[source.id] ?? { id: source.id, error: 'complete-check-deadline-exceeded' }); }
}
