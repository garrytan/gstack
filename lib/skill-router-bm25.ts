/**
 * Calibrated BM25F lexical pre-turn skill router, strictly gated to the
 * Particle model family.
 *
 * Frontier models already route and lazy-load skills reliably from static
 * descriptions alone, so this module returns null for every non-Particle model
 * unless a caller explicitly opts in for testing. For Particle sessions it
 * scores the prompt in memory over SKILL.md catalog metadata (name, triggers,
 * description, headings, and a bounded body excerpt) and emits a single
 * tail-only advisory hint when all four specificity and margin gates clear.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PARTICLE_MODEL_RE } from './model-families';

export const ADVISORY_HINT_FRAMING = 'verify fit; ignore if unrelated';

export interface Bm25RouterConfig {
  /** Minimum combined [0, 1] score required to emit a non-explicit hint. */
  readonly minScore: number;
  /** Minimum distinct query terms matching skill metadata (name, triggers, description). */
  readonly minMetaTerms: number;
  /** Minimum cumulative IDF mass across matched metadata terms. */
  readonly minIdf: number;
  /** Minimum top1 / top2 score ratio required to break sibling ties. */
  readonly minMargin: number;
  /** BM25F term frequency saturation parameter. */
  readonly k1: number;
}

export const DEFAULT_BM25_ROUTER_CONFIG: Bm25RouterConfig = Object.freeze({
  minScore: 0.56,
  minMetaTerms: 2,
  minIdf: 5.2,
  minMargin: 1.22,
  k1: 1.2,
});

export interface SkillCatalogEntry {
  readonly name: string;
  readonly dir: string;
  readonly file: string;
  readonly aliases: readonly string[];
  readonly description: string;
  readonly triggers: readonly string[];
  readonly headings: string;
  readonly body: string;
  readonly disableModelInvocation: boolean;
}

export interface SkillScoreDetail {
  readonly skill: string;
  readonly file: string;
  readonly score: number;
  readonly bm25: number;
  readonly bm25Norm: number;
  readonly triggerCoverage: number;
  readonly trigramCosine: number;
  readonly matchedMetaTerms: number;
  readonly idfMass: number;
}

export interface SkillRouteMatch {
  readonly skill: string;
  readonly file: string;
  readonly score: number;
  readonly margin: number;
  readonly matchedMetaTerms: number;
  readonly idfMass: number;
  readonly explicit: boolean;
  readonly hint: string;
  readonly runnerUp: { readonly skill: string; readonly score: number } | null;
}

export interface RouteOptions {
  /** Active model ID; non-Particle models fail closed and return null. */
  readonly modelId?: string | null;
  /** Explicit test opt-in that bypasses the Particle-only model gate. */
  readonly allowNonParticle?: boolean;
  /** Optional threshold overrides merged on top of DEFAULT_BM25_ROUTER_CONFIG. */
  readonly config?: Partial<Bm25RouterConfig>;
}

export type RouteRejectionReason =
  | 'non_particle_model'
  | 'empty_query'
  | 'no_candidates'
  | 'below_score'
  | 'below_meta_terms'
  | 'below_idf'
  | 'below_margin';

export interface RouteEvaluation {
  readonly match: SkillRouteMatch | null;
  readonly gatedOutByModel: boolean;
  readonly rejectedReason: RouteRejectionReason | null;
  readonly topCandidates: readonly SkillScoreDetail[];
  readonly margin: number;
}

type FieldName = 'name' | 'triggers' | 'description' | 'headings' | 'body';

interface TrigramVector {
  readonly weights: ReadonlyMap<string, number>;
  readonly norm: number;
}

interface TriggerPhrase {
  readonly raw: string;
  readonly tokens: readonly string[];
}

interface IndexedSkill {
  readonly entry: SkillCatalogEntry;
  readonly fieldLengths: Record<FieldName, number>;
  readonly fieldTf: Record<FieldName, ReadonlyMap<string, number>>;
  readonly metaTerms: ReadonlySet<string>;
  readonly phrases: readonly TriggerPhrase[];
  readonly trigrams: TrigramVector;
}

export interface Bm25SkillIndex {
  readonly size: number;
  readonly skills: readonly IndexedSkill[];
  readonly avgdl: Record<FieldName, number>;
  readonly idf: ReadonlyMap<string, number>;
  readonly bm25Idf: ReadonlyMap<string, number>;
  readonly explicitMap: ReadonlyMap<string, IndexedSkill>;
}

const FIELDS: readonly FieldName[] = ['name', 'triggers', 'description', 'headings', 'body'];
const FIELD_WEIGHTS: Record<FieldName, number> = {
  name: 4.0,
  triggers: 3.5,
  description: 2.2,
  headings: 0.8,
  body: 0.2,
};
const FIELD_B: Record<FieldName, number> = {
  name: 0.2,
  triggers: 0.25,
  description: 0.4,
  headings: 0.5,
  body: 0.75,
};

const BM25_FLOOR = 13.5;
const BODY_EXCERPT_CHARS = 3000;
const PROMPT_HEAD_CHARS = 4000;
const PROMPT_TAIL_CHARS = 1000;
const DEFAULT_ROOT = path.resolve(import.meta.dir, '..');

const STOPWORDS = new Set(
  (
    'a an the this that these those it its i me my we our us you your he she they them their ' +
    'is are was were be been being am do does did done to of in on at by for from with as into onto about and or but ' +
    'so if then than just please can could would should will shall may might must some any all here there now ' +
    'up out over get got let lets want need make sure ok okay hey hi use when whenever after before what how why ' +
    'only also still through while where who which dont without'
  ).split(' '),
);

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const EXPLICIT_SLASH_RE = /(?:^|[\s([{"'`])\/([a-z][a-z0-9-]*)(?=$|[\s.,;:!?)\]}"'`])/gi;
const indexCache = new Map<string, Bm25SkillIndex>();

/** Return true only for registered Particle model family IDs. */
export function isParticleModel(modelId: string | null | undefined): boolean {
  if (!modelId) return false;
  const normalized = modelId.trim().toLowerCase().replace(/\[[^\]]*\]$/, '').trim();
  return normalized.length > 0 && PARTICLE_MODEL_RE.test(normalized);
}

/** Light English stemmer aligned with lexical trigger matching. */
export function stemWord(word: string): string {
  let s = word.toLowerCase().replace(/'s$/, '');
  if (s.length > 4 && s.endsWith('ies')) s = s.slice(0, -3) + 'y';
  else if (s.length > 4 && /(?:xes|sses|shes|ches|zes)$/.test(s)) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith('s') && !s.endsWith('ss') && !s.endsWith('us')) s = s.slice(0, -1);
  if (s.length > 5 && s.endsWith('ing')) s = s.slice(0, -3);
  else if (s.length > 4 && s.endsWith('ed')) s = s.slice(0, -2);
  if (/([b-df-hj-np-tv-z])\1$/.test(s) && !/(?:ll|ss|zz|ff)$/.test(s)) s = s.slice(0, -1);
  return s;
}

/** Strip Markdown fenced code blocks (including unclosed trailing fences). */
function stripFencedCode(text: string): string {
  const out: string[] = [];
  let fence = '';
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    const m = FENCE_RE.exec(line);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !m[2].trim()) fence = '';
      continue;
    }
    if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
      fence = m[1];
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

/** Remove negative-scope disclaimers so redirect clauses do not steal matches from sibling skills. */
function stripNegativeScopeClauses(text: string): string {
  return text
    .replace(/\s*\(gstack\)\s*$/i, '')
    .replace(
      /\((?:[^()]*\b(?:not for|skip for)\b[^()]*|(?:[^()]*;\s*)?(?:for|to)\s+[^()]*,\s*use\s+\/[a-z0-9-]+[^()]*)\)/gi,
      ' ',
    )
    .replace(
      /(?:^|[.!?]\s+)(?:not for|skip for|deploying is \/[a-z0-9-]+|for [^.!?;]{1,60},\s*use \/[a-z0-9-]+)[^.!?]*[.!?]?/gi,
      ' ',
    )
    .replace(/\bwithout\s+(?:[a-z]+\s+){0,2}[a-z]+/gi, ' ');
}

function boundPromptWindow(prompt: string): string {
  if (prompt.length <= PROMPT_HEAD_CHARS + PROMPT_TAIL_CHARS) return prompt;
  return `${prompt.slice(0, PROMPT_HEAD_CHARS)}\n${prompt.slice(-PROMPT_TAIL_CHARS)}`;
}

/** Tokenize prose into stemmed content terms while dropping URLs, code fences, and multi-segment paths. */
export function tokenizeLexical(text: string): string[] {
  const cleaned = stripFencedCode(text)
    .replace(/\bhttps?:\/\/\S+/gi, ' ')
    .replace(
      /(?:^|\s)(?:(?:\.{1,2}|~)?\/[a-z0-9._-]+(?:\/[a-z0-9._-]+)*|[a-z0-9_-]+\/[a-z0-9._-]+(?:\/[a-z0-9._-]+)+|[a-z0-9_-]+\/[a-z0-9._-]+\.[a-z0-9]{1,8})(?=$|[\s.,;:!?)\]}"'`])/gi,
      ' ',
    )
    .toLowerCase()
    .replace(/\bpull[- ]requests?\b/g, 'pr');
  const raw = cleaned.match(/[a-z0-9]+/g) ?? [];
  const out: string[] = [];
  for (const token of raw) {
    if (token.length <= 1 || STOPWORDS.has(token)) continue;
    const stemmed = stemWord(token);
    if (stemmed.length > 1 && !STOPWORDS.has(stemmed)) out.push(stemmed);
  }
  return out;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

/** Parse frontmatter metadata, headings, and bounded body excerpt from a SKILL.md document. */
export function parseSkillFrontmatter(
  content: string,
  fallbackName: string,
): Omit<SkillCatalogEntry, 'dir' | 'file' | 'aliases'> {
  const normalized = content.replace(/\r\n/g, '\n');
  const fmEnd = normalized.startsWith('---\n') ? normalized.indexOf('\n---', 4) : -1;
  const fm = fmEnd > 0 ? normalized.slice(4, fmEnd) : '';
  const bodyRaw = fmEnd > 0 ? normalized.slice(fmEnd + 4) : normalized;
  const lines = fm.split('\n');

  let name = fallbackName;
  let description = '';
  let disableModelInvocation = false;
  const triggers: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const nameMatch = /^name:\s*(.+)$/.exec(line);
    if (nameMatch) {
      name = unquoteYamlScalar(nameMatch[1]);
      continue;
    }
    if (/^disable-model-invocation:\s*true\b/i.test(line)) {
      disableModelInvocation = true;
      continue;
    }
    const descMatch = /^description:\s*(.*)$/.exec(line);
    if (descMatch) {
      const rest = descMatch[1].trim();
      if (/^[|>][-+]?$/.test(rest) || rest === '') {
        const block: string[] = [];
        for (let j = i + 1; j < lines.length; j++) {
          if (/^\s+/.test(lines[j]) || lines[j].trim() === '') {
            block.push(lines[j].trim());
            i = j;
          } else {
            break;
          }
        }
        description = block.filter(Boolean).join(' ').trim();
      } else {
        description = unquoteYamlScalar(rest);
      }
      continue;
    }
    if (line.trimEnd() === 'triggers:') {
      for (let j = i + 1; j < lines.length; j++) {
        const itemMatch = /^\s*-\s+(.*)$/.exec(lines[j]);
        if (!itemMatch) break;
        const item = unquoteYamlScalar(itemMatch[1]);
        if (item) triggers.push(item);
        i = j;
      }
    }
  }

  const bodyNoCode = stripFencedCode(bodyRaw.replace(/<!--[\s\S]*?-->/g, ' '));
  const headings = [...bodyNoCode.matchAll(/^#{1,3}\s+(.+)$/gm)]
    .map(m => m[1].trim())
    .filter(h => !/preamble|askuserquestion|completion status/i.test(h))
    .join(' ');
  const body = bodyNoCode.slice(0, BODY_EXCERPT_CHARS);

  return { name, description, triggers, headings, body, disableModelInvocation };
}

/** Load unique top-level SKILL.md catalog entries from a repository root directory. */
export function loadSkillCatalog(rootDir: string = DEFAULT_ROOT): SkillCatalogEntry[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(rootDir).sort();
  } catch {
    return [];
  }

  const byName = new Map<string, SkillCatalogEntry & { aliasSet: Set<string> }>();
  for (const dir of entries) {
    if (dir.startsWith('.') || dir === 'node_modules') continue;
    const skillPath = path.join(rootDir, dir, 'SKILL.md');
    let content: string;
    try {
      if (!fs.statSync(skillPath).isFile()) continue;
      content = fs.readFileSync(skillPath, 'utf-8');
    } catch {
      continue;
    }
    const parsed = parseSkillFrontmatter(content, dir);
    const existing = byName.get(parsed.name);
    if (!existing) {
      const aliasSet = new Set<string>();
      if (dir !== parsed.name) aliasSet.add(dir);
      byName.set(parsed.name, {
        ...parsed,
        dir,
        file: `${dir}/SKILL.md`,
        aliases: [],
        aliasSet,
      });
    } else if (dir === parsed.name) {
      existing.aliasSet.add(existing.dir);
      byName.set(parsed.name, {
        ...parsed,
        dir,
        file: `${dir}/SKILL.md`,
        aliases: [],
        aliasSet: existing.aliasSet,
      });
    } else {
      existing.aliasSet.add(dir);
    }
  }

  return [...byName.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ aliasSet, ...entry }) => ({ ...entry, aliases: [...aliasSet].sort() }));
}

function buildTrigramVector(text: string): TrigramVector {
  const normalized = ` ${text.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()} `;
  const weights = new Map<string, number>();
  for (let i = 0; i <= normalized.length - 3; i++) {
    const gram = normalized.slice(i, i + 3);
    if (gram.trim().length > 0) weights.set(gram, (weights.get(gram) ?? 0) + 1);
  }
  let sumSq = 0;
  for (const v of weights.values()) sumSq += v * v;
  return { weights, norm: Math.sqrt(sumSq) || 1 };
}

function trigramCosine(a: TrigramVector, b: TrigramVector): number {
  let dot = 0;
  const [small, large] = a.weights.size <= b.weights.size ? [a.weights, b.weights] : [b.weights, a.weights];
  for (const [gram, weight] of small) {
    const other = large.get(gram);
    if (other !== undefined) dot += weight * other;
  }
  return dot / (a.norm * b.norm);
}

function countTerms(tokens: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  return counts;
}

/** Build an in-memory calibrated BM25F + trigger-coverage + char-3gram index. */
export function buildBm25Index(entries: ReadonlyArray<SkillCatalogEntry>): Bm25SkillIndex {
  const skills: IndexedSkill[] = [];
  const metaDf = new Map<string, number>();
  const allDf = new Map<string, number>();
  const totals: Record<FieldName, number> = { name: 0, triggers: 0, description: 0, headings: 0, body: 0 };

  for (const entry of entries) {
    const cleanDesc = stripNegativeScopeClauses(entry.description);
    const cleanTriggers = entry.triggers.map(stripNegativeScopeClauses);
    const fieldTokens: Record<FieldName, string[]> = {
      name: tokenizeLexical(entry.name),
      triggers: cleanTriggers.flatMap(tokenizeLexical),
      description: tokenizeLexical(cleanDesc),
      headings: tokenizeLexical(entry.headings),
      body: tokenizeLexical(entry.body),
    };
    const fieldLengths: Record<FieldName, number> = {
      name: fieldTokens.name.length,
      triggers: fieldTokens.triggers.length,
      description: fieldTokens.description.length,
      headings: fieldTokens.headings.length,
      body: fieldTokens.body.length,
    };
    for (const f of FIELDS) totals[f] += fieldLengths[f];

    const fieldTf: Record<FieldName, ReadonlyMap<string, number>> = {
      name: countTerms(fieldTokens.name),
      triggers: countTerms(fieldTokens.triggers),
      description: countTerms(fieldTokens.description),
      headings: countTerms(fieldTokens.headings),
      body: countTerms(fieldTokens.body),
    };
    const metaTerms = new Set([...fieldTokens.name, ...fieldTokens.triggers, ...fieldTokens.description]);
    for (const term of metaTerms) metaDf.set(term, (metaDf.get(term) ?? 0) + 1);
    const allTerms = new Set([...metaTerms, ...fieldTokens.headings, ...fieldTokens.body]);
    for (const term of allTerms) allDf.set(term, (allDf.get(term) ?? 0) + 1);

    const phrases: TriggerPhrase[] = [];
    for (let i = 0; i < cleanTriggers.length; i++) {
      const uniqueToks = [...new Set(tokenizeLexical(cleanTriggers[i]))];
      if (uniqueToks.length > 0) phrases.push({ raw: entry.triggers[i].toLowerCase(), tokens: uniqueToks });
    }
    const trigrams = buildTrigramVector([entry.name.replace(/-/g, ' '), ...cleanTriggers, cleanDesc].join(' '));
    skills.push({ entry, fieldLengths, fieldTf, metaTerms, phrases, trigrams });
  }

  const n = skills.length;
  const avgdl: Record<FieldName, number> = {
    name: n > 0 ? totals.name / n || 1 : 1,
    triggers: n > 0 ? totals.triggers / n || 1 : 1,
    description: n > 0 ? totals.description / n || 1 : 1,
    headings: n > 0 ? totals.headings / n || 1 : 1,
    body: n > 0 ? totals.body / n || 1 : 1,
  };

  const idf = new Map<string, number>();
  for (const [term, df] of metaDf) {
    idf.set(term, Math.log((n - df + 0.5) / (df + 0.5) + 1));
  }
  const bm25Idf = new Map<string, number>();
  for (const [term, df] of allDf) {
    bm25Idf.set(term, Math.log((n - df + 0.5) / (df + 0.5) + 1));
  }

  const explicitMap = new Map<string, IndexedSkill>();
  for (const item of skills) {
    explicitMap.set(item.entry.name.toLowerCase(), item);
  }
  for (const item of skills) {
    for (const alias of item.entry.aliases) {
      const key = alias.toLowerCase();
      if (!explicitMap.has(key)) explicitMap.set(key, item);
    }
    const prefixed = `gstack-${item.entry.name.toLowerCase()}`;
    if (!item.entry.name.toLowerCase().startsWith('gstack-') && !explicitMap.has(prefixed)) {
      explicitMap.set(prefixed, item);
    }
  }

  return { size: n, skills, avgdl, idf, bm25Idf, explicitMap };
}

/** Return a cached BM25F index built from a repository's SKILL.md catalog. */
export function loadDefaultBm25Index(rootDir: string = DEFAULT_ROOT): Bm25SkillIndex {
  const key = path.resolve(rootDir);
  const cached = indexCache.get(key);
  if (cached) return cached;
  const built = buildBm25Index(loadSkillCatalog(key));
  indexCache.set(key, built);
  return built;
}

/** Clear cached indexes (primarily for isolated tests). */
export function clearBm25IndexCache(): void {
  indexCache.clear();
}

/** Format a compact tail-only advisory hint string. */
export function formatAdvisoryTailHint(skill: string, score: number): string {
  return `[skill-hint] candidate=/${skill} (score=${score.toFixed(2)}) - ${ADVISORY_HINT_FRAMING}`;
}

/** Append an advisory hint strictly at the tail of a prompt, or return the prompt unchanged. */
export function appendAdvisoryTailHint(prompt: string, match: SkillRouteMatch | null): string {
  if (!match) return prompt;
  const trimmed = prompt.trimEnd();
  return trimmed ? `${trimmed}\n\n${match.hint}` : match.hint;
}

function resolveExplicitSlash(index: Bm25SkillIndex, prompt: string): IndexedSkill | null {
  const prose = boundPromptWindow(stripFencedCode(prompt));
  EXPLICIT_SLASH_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = EXPLICIT_SLASH_RE.exec(prose)) !== null) {
    const candidate = index.explicitMap.get(m[1].toLowerCase());
    if (candidate) return candidate;
  }
  return null;
}

function resolveConfig(overrides?: Partial<Bm25RouterConfig>): Bm25RouterConfig {
  const safe = (value: number | undefined, fallback: number, min = 0): number =>
    typeof value === 'number' && Number.isFinite(value) && value >= min ? value : fallback;
  return {
    minScore: safe(overrides?.minScore, DEFAULT_BM25_ROUTER_CONFIG.minScore, 0),
    minMetaTerms: safe(overrides?.minMetaTerms, DEFAULT_BM25_ROUTER_CONFIG.minMetaTerms, 0),
    minIdf: safe(overrides?.minIdf, DEFAULT_BM25_ROUTER_CONFIG.minIdf, 0),
    minMargin: safe(overrides?.minMargin, DEFAULT_BM25_ROUTER_CONFIG.minMargin, 0),
    k1: safe(overrides?.k1, DEFAULT_BM25_ROUTER_CONFIG.k1, 0.01),
  };
}

function idfFrom(table: ReadonlyMap<string, number>, size: number, term: string): number {
  const existing = table.get(term);
  if (existing !== undefined) return existing;
  return Math.log((size + 0.5) / 0.5 + 1);
}

function scoreSkill(
  index: Bm25SkillIndex,
  item: IndexedSkill,
  queryTerms: readonly string[],
  querySet: ReadonlySet<string>,
  queryLower: string,
  queryTrigrams: TrigramVector,
  k1: number,
): Omit<SkillScoreDetail, 'bm25Norm' | 'score'> {
  let bm25 = 0;
  let matchedMetaTerms = 0;
  let idfMass = 0;

  for (const term of queryTerms) {
    let tfWeighted = 0;
    for (const f of FIELDS) {
      const tf = item.fieldTf[f].get(term) ?? 0;
      if (tf > 0) {
        tfWeighted += FIELD_WEIGHTS[f] * (tf / (1 - FIELD_B[f] + FIELD_B[f] * (item.fieldLengths[f] / index.avgdl[f])));
      }
    }
    const wBm25Idf = idfFrom(index.bm25Idf, index.size, term);
    if (tfWeighted > 0) bm25 += wBm25Idf * ((tfWeighted * (k1 + 1)) / (tfWeighted + k1));
    if (item.metaTerms.has(term)) {
      matchedMetaTerms++;
      idfMass += idfFrom(index.idf, index.size, term);
    }
  }

  let triggerCoverage = 0;
  for (const phrase of item.phrases) {
    let hitWeight = 0;
    let totalWeight = 0;
    for (const term of phrase.tokens) {
      const w = idfFrom(index.idf, index.size, term);
      totalWeight += w;
      if (querySet.has(term)) hitWeight += w;
    }
    const rawCov = totalWeight > 0 ? hitWeight / totalWeight : 0;
    let cov: number;
    if (phrase.tokens.length === 1) {
      cov = rawCov * 0.6;
    } else {
      const contiguousBonus = phrase.raw.length >= 4 && queryLower.includes(phrase.raw) ? 0.15 : 0;
      cov = Math.min(1, rawCov * 0.85 + contiguousBonus);
    }
    if (cov > triggerCoverage) triggerCoverage = cov;
  }

  return {
    skill: item.entry.name,
    file: item.entry.file,
    bm25,
    triggerCoverage,
    trigramCosine: trigramCosine(queryTrigrams, item.trigrams),
    matchedMetaTerms,
    idfMass,
  };
}

/** Evaluate a prompt with full gate diagnostics while enforcing the Particle-only model gate. */
export function evaluateSkillRoute(
  index: Bm25SkillIndex,
  prompt: string,
  options: RouteOptions = {},
): RouteEvaluation {
  if (!options.allowNonParticle && !isParticleModel(options.modelId)) {
    return { match: null, gatedOutByModel: true, rejectedReason: 'non_particle_model', topCandidates: [], margin: 0 };
  }

  const trimmed = prompt.trim();
  if (!trimmed) {
    return { match: null, gatedOutByModel: false, rejectedReason: 'empty_query', topCandidates: [], margin: 0 };
  }
  if (index.size === 0) {
    return { match: null, gatedOutByModel: false, rejectedReason: 'no_candidates', topCandidates: [], margin: 0 };
  }

  const explicit = resolveExplicitSlash(index, trimmed);
  if (explicit) {
    const match: SkillRouteMatch = {
      skill: explicit.entry.name,
      file: explicit.entry.file,
      score: 1,
      margin: Number.POSITIVE_INFINITY,
      matchedMetaTerms: explicit.metaTerms.size,
      idfMass: Number.POSITIVE_INFINITY,
      explicit: true,
      hint: formatAdvisoryTailHint(explicit.entry.name, 1),
      runnerUp: null,
    };
    return { match, gatedOutByModel: false, rejectedReason: null, topCandidates: [], margin: Number.POSITIVE_INFINITY };
  }

  const proseWindow = boundPromptWindow(stripFencedCode(trimmed));
  const queryTerms = [...new Set(tokenizeLexical(proseWindow))];
  if (queryTerms.length === 0) {
    return { match: null, gatedOutByModel: false, rejectedReason: 'empty_query', topCandidates: [], margin: 0 };
  }

  const cfg = resolveConfig(options.config);
  const querySet = new Set(queryTerms);
  const queryLower = proseWindow.toLowerCase();
  const queryTrigrams = buildTrigramVector(queryTerms.join(' '));

  const rawScores: Array<Omit<SkillScoreDetail, 'bm25Norm' | 'score'>> = [];
  let maxBm25 = 0;
  for (const item of index.skills) {
    if (item.entry.disableModelInvocation) continue;
    const detail = scoreSkill(index, item, queryTerms, querySet, queryLower, queryTrigrams, cfg.k1);
    if (detail.bm25 > maxBm25) maxBm25 = detail.bm25;
    rawScores.push(detail);
  }
  if (rawScores.length === 0) {
    return { match: null, gatedOutByModel: false, rejectedReason: 'no_candidates', topCandidates: [], margin: 0 };
  }

  const denom = Math.max(maxBm25, BM25_FLOOR);
  const ranked: SkillScoreDetail[] = rawScores
    .map(r => {
      const bm25Norm = r.bm25 / denom;
      const score = Math.min(1, 0.58 * bm25Norm + 0.30 * r.triggerCoverage + 0.12 * r.trigramCosine);
      return { ...r, bm25Norm, score };
    })
    .sort((a, b) => b.score - a.score || a.skill.localeCompare(b.skill));

  const top1 = ranked[0];
  const top2 = ranked[1] ?? null;
  const margin = top2 && top2.score > 0 ? top1.score / top2.score : Number.POSITIVE_INFINITY;
  const topCandidates = ranked.slice(0, 3);

  if (top1.matchedMetaTerms < cfg.minMetaTerms) {
    return { match: null, gatedOutByModel: false, rejectedReason: 'below_meta_terms', topCandidates, margin };
  }
  if (top1.idfMass < cfg.minIdf) {
    return { match: null, gatedOutByModel: false, rejectedReason: 'below_idf', topCandidates, margin };
  }
  if (top1.score <= 0 || top1.score < cfg.minScore) {
    return { match: null, gatedOutByModel: false, rejectedReason: 'below_score', topCandidates, margin };
  }
  if (margin < cfg.minMargin) {
    return { match: null, gatedOutByModel: false, rejectedReason: 'below_margin', topCandidates, margin };
  }

  const match: SkillRouteMatch = {
    skill: top1.skill,
    file: top1.file,
    score: top1.score,
    margin,
    matchedMetaTerms: top1.matchedMetaTerms,
    idfMass: top1.idfMass,
    explicit: false,
    hint: formatAdvisoryTailHint(top1.skill, top1.score),
    runnerUp: top2 ? { skill: top2.skill, score: top2.score } : null,
  };
  return { match, gatedOutByModel: false, rejectedReason: null, topCandidates, margin };
}

/**
 * Route a user prompt to a single advisory skill hint for Particle models.
 * Returns null for all non-Particle models unless options.allowNonParticle is true.
 */
export function routeSkillBm25(
  index: Bm25SkillIndex,
  prompt: string,
  options: RouteOptions = {},
): SkillRouteMatch | null {
  return evaluateSkillRoute(index, prompt, options).match;
}
