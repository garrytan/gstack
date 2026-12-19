export type RowScope = 'all_rows' | 'filtered_only' | 'selected_only' | 'unspecified';

export type ExportFormat = 'csv' | 'json' | 'xlsx' | 'pdf' | 'tsv';

export type IntentAction =
  | 'add_export'
  | 'update_export'
  | 'remove_columns'
  | 'filter_view'
  | 'sort_view'
  | 'add_feature'
  | 'modify_view'
  | 'cancel'
  | 'unknown';

export interface IntentFilter {
  field?: string;
  operator?: 'eq' | 'neq' | 'contains' | 'gt' | 'lt' | 'active';
  value?: string;
  raw: string;
}

export interface IntentCorrection {
  field: 'rowScope' | 'target' | 'format' | 'excludedColumns' | 'filters' | 'action';
  superseded: string;
  resolvedTo: string;
  marker: string;
  supersededClause: string;
  replacementClause: string;
}

export interface IntentSpec {
  action: IntentAction;
  target: string | null;
  format: ExportFormat | null;
  rowScope: RowScope;
  excludedColumns: string[];
  filters: IntentFilter[];
  correctionsApplied: IntentCorrection[];
  ambiguities: string[];
  needsClarification: boolean;
  clarificationQuestion: string | null;
  confidence: number;
  rawTranscript: string;
}

export interface ResolveClarificationOptions {
  clarificationsUsed?: number;
  maxClarifications?: number;
}

export type ResolveClarificationResult =
  | { ok: true; spec: IntentSpec; cancelled: boolean }
  | { ok: false; code: 'VOICE_CLARIFY_EXHAUSTED'; spec: IntentSpec; reason: string };

interface ClauseSegment {
  text: string;
  marker: string | null;
}

interface ParsedClause {
  action: IntentAction;
  target: string | null;
  format: ExportFormat | null;
  rowScope: RowScope;
  excludedColumns: string[];
  filters: IntentFilter[];
  concreteFeature: string | null;
  isVagueImprovement: boolean;
}

const PURE_CANCEL_RE = /^(?:\/cancel|cancel(?:\s+(?:this|that|it|now|build|request|session|export))?|abort|stop(?:\s+this)?|never\s*mind|forget\s+it)[.!?\s]*$/i;

const SELF_CORRECTION_RE = /(?:(?:\s*[\u2014\u2013-]+\s*|\s*[,;.]\s*|\s+)(actually\s+wait|wait\s+actually|wait\s+no|oh\s+wait|scratch\s+that|on\s+second\s+thought|change\s+that\s+to|forget\s+that|never\s*mind|make\s+that|rather|actually|instead|correction|not\s+that)(?:\s*[,;:]\s*|\s+)|(?:\s*[\u2014\u2013-]+\s*|\s*[,;.]\s*)(no)(?:\s*,\s*|\s+(?=(?:only|just|wait|make|use|keep|do|export|show|filtered|selected|all)\b)))/gi;

const COLUMN_STOP_WORDS = new Set([
  'it', 'that', 'them', 'this', 'everything', 'all', 'rows', 'row',
  'all_rows', 'filtered_rows', 'selected_rows', 'list', 'table', 'view',
  'report', 'export', 'data', 'items', 'records', 'entries', 'results',
]);

const VAGUE_CHANGE_RE = /\b(?:make\s+(?:it|this|that|the\s+(?:page|view|screen|ui|app|table|list|report))\s+(?:nicer|better|cleaner|prettier|good|cooler|pop|modern|look\s+(?:better|nicer|good))|(?:clean|spruce|jazz|polish|tidy)\s+(?:it|this|that)\s+up|(?:fix|improve|update|redo|tweak)\s+(?:it|this|that|the\s+(?:page|view|ui)))\b/i;

const FORMAT_PATTERNS: Array<[ExportFormat, RegExp]> = [
  ['csv', /\bcsv\b/i],
  ['tsv', /\btsv\b/i],
  ['json', /\bjson\b/i],
  ['xlsx', /\b(?:xlsx|excel|spreadsheet)\b/i],
  ['pdf', /\bpdf\b/i],
];

function normalizeText(raw: string): string {
  return raw
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function toIdentifier(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function dedupeStrings(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function dedupeFilters(items: IntentFilter[]): IntentFilter[] {
  const seen = new Set<string>();
  const out: IntentFilter[] = [];
  for (const item of items) {
    const key = `${item.field ?? ''}|${item.operator ?? ''}|${item.value ?? ''}|${item.raw.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...item });
  }
  return out;
}

export function isCancelCommand(text: string): boolean {
  const cleaned = normalizeText(text);
  return cleaned.length > 0 && PURE_CANCEL_RE.test(cleaned);
}

function splitSelfCorrectionClauses(text: string): ClauseSegment[] {
  const cleaned = normalizeText(text);
  if (!cleaned) return [];
  const matches = [...cleaned.matchAll(SELF_CORRECTION_RE)];
  if (matches.length === 0) return [{ text: cleaned, marker: null }];

  const segments: ClauseSegment[] = [];
  let cursor = 0;
  let pendingMarker: string | null = null;
  for (const m of matches) {
    const idx = m.index ?? 0;
    const before = cleaned.slice(cursor, idx).replace(/[,;:\s\u2014\u2013-]+$/g, '').trim();
    const marker = (m[1] ?? m[2] ?? '').trim().toLowerCase();
    const afterStart = idx + m[0].length;
    const rest = cleaned.slice(afterStart).trim();
    if (!before || !rest) continue;
    segments.push({ text: before, marker: pendingMarker });
    pendingMarker = marker;
    cursor = afterStart;
  }
  const tail = cleaned.slice(cursor).replace(/^[,;:\s\u2014\u2013-]+/g, '').trim();
  if (tail) segments.push({ text: tail, marker: pendingMarker });
  return segments.length > 0 ? segments : [{ text: cleaned, marker: null }];
}

function extractFormat(text: string): ExportFormat | null {
  const kv = /\bformat\s*[:=]\s*(csv|tsv|json|xlsx|pdf)\b/i.exec(text);
  if (kv) return kv[1].toLowerCase() as ExportFormat;
  for (const [fmt, re] of FORMAT_PATTERNS) {
    if (re.test(text)) return fmt;
  }
  return null;
}

function extractRowScope(text: string): RowScope {
  if (/\b(?:scope\s*[:=]\s*)?filtered_only\b/i.test(text)) return 'filtered_only';
  if (/\b(?:scope\s*[:=]\s*)?selected_only\b/i.test(text)) return 'selected_only';
  if (/\b(?:scope\s*[:=]\s*)?all_rows\b/i.test(text)) return 'all_rows';

  if (
    /\b(?:filtered\s+(?:rows?|ones?|view|items?|records?|entries|results?|subset|list)|only\s+(?:the\s+)?filtered|just\s+(?:the\s+)?filtered|(?:current|active)\s+filter(?:s|\s+view|\s+results?)?|matching\s+(?:the\s+)?(?:current\s+)?filter|what\s+matches\s+the\s+(?:current\s+)?filter|visible\s+filtered)\b/i.test(text)
  ) {
    return 'filtered_only';
  }
  if (/\b(?:selected\s+(?:rows?|ones?|items?|records?|entries)|only\s+(?:the\s+)?selected|just\s+(?:the\s+)?selected|checked\s+rows?)\b/i.test(text)) {
    return 'selected_only';
  }
  if (/\b(?:all\s+(?:rows?|records?|items?|entries|data)|every\s+row|everything|whole\s+(?:list|table|dataset|set)|entire\s+(?:list|table|dataset)|full\s+(?:list|table|dataset))\b/i.test(text)) {
    return 'all_rows';
  }
  return 'unspecified';
}

function extractExcludedColumns(text: string): string[] {
  const found: string[] = [];
  const re = /\b(?:remove|drop|exclude|hide|omit|strip(?:\s+out)?|leave\s+out|without|don'?t\s+include|do\s+not\s+include)\s+(?:the\s+)?([a-z0-9][a-z0-9\s,_-]{0,80}?)(?=\s+(?:from\b|in\b|on\b|when\b|where\b|and\s+(?:filter|sort|export|keep|show|preserve)\b)|[.;!?]|$)/gi;
  for (const m of text.matchAll(re)) {
    const rawList = m[1] ?? '';
    const parts = rawList.split(/\s*,\s*|\s+\band\b\s+/i);
    for (const rawPart of parts) {
      const stripped = rawPart
        .replace(/^(?:the|a|an)\s+/i, '')
        .replace(/\s+(?:columns?|fields?|attrs?|attributes?)$/i, '')
        .trim();
      const id = toIdentifier(stripped);
      if (!id || id.length > 48 || COLUMN_STOP_WORDS.has(id)) continue;
      if (/^(?:all|filtered|selected)_/.test(id)) continue;
      found.push(id);
    }
  }
  return dedupeStrings(found);
}

function extractFilters(text: string): IntentFilter[] {
  const filters: IntentFilter[] = [];
  const clauseRe = /\bwhere\s+([^.;!?]+?)(?=\s+(?:without\b|excluding\b|sorted\b|export\b|as\s+(?:csv|json|tsv|xlsx|pdf)\b)|[.;!?]|$)/gi;
  const predRe = /^([a-z][a-z0-9_\s]{0,30}?)\s+(is\s+not|!=|equals|is|=|contains|includes|greater\s+than|>|over|above|less\s+than|<|under|below)\s+([a-z0-9_.-]+(?:\s+[a-z0-9_.-]+)?)$/i;
  for (const cm of text.matchAll(clauseRe)) {
    const parts = cm[1].split(/\s+\band\b\s+/i);
    for (const part of parts) {
      const m = predRe.exec(part.trim());
      if (!m) continue;
      const field = toIdentifier(m[1]);
      const opRaw = m[2].toLowerCase().replace(/\s+/g, ' ');
      const value = m[3].trim().toLowerCase();
      const operator: IntentFilter['operator'] =
        opRaw === 'is not' || opRaw === '!=' ? 'neq'
          : opRaw === 'contains' || opRaw === 'includes' ? 'contains'
            : opRaw === 'greater than' || opRaw === '>' || opRaw === 'over' || opRaw === 'above' ? 'gt'
              : opRaw === 'less than' || opRaw === '<' || opRaw === 'under' || opRaw === 'below' ? 'lt'
                : 'eq';
      if (field && value) filters.push({ field, operator, value, raw: part.trim() });
    }
  }

  const filterByRe = /\bfilter(?:ed)?\s+by\s+([a-z][a-z0-9_]{0,30})\s*(?:=|:|\bis\b)\s*([a-z0-9_.-]+)/gi;
  for (const m of text.matchAll(filterByRe)) {
    filters.push({
      field: toIdentifier(m[1]),
      operator: 'eq',
      value: m[2].trim().toLowerCase(),
      raw: m[0].trim(),
    });
  }

  const statusRe = /\b(?:only|just|show\s+only)\s+(?:the\s+)?(active|archived|open|closed|pending|verified|published|completed|draft|unread)\s+(?:rows?|items?|records?|entries)\b/gi;
  for (const m of text.matchAll(statusRe)) {
    filters.push({
      field: 'status',
      operator: 'eq',
      value: m[1].toLowerCase(),
      raw: m[0].trim(),
    });
  }

  return dedupeFilters(filters);
}

function extractConcreteFeature(text: string): string | null {
  const m = /\b(?:add|create|build|include|enable|put|show)\s+(?:a|an|the)?\s*([a-z0-9][a-z0-9\s-]{2,48}?)(?=\s+(?:to\b|in\b|on\b|for\b|at\b|with\b|that\b)|[.,;!?]|$)/i.exec(text);
  if (!m) return null;
  const candidate = toIdentifier(m[1]);
  if (!candidate || COLUMN_STOP_WORDS.has(candidate) || /^(?:it|something|stuff|things|change|changes)$/.test(candidate)) {
    return null;
  }
  return candidate;
}

function parseSingleClause(text: string): ParsedClause {
  const format = extractFormat(text);
  const rowScope = extractRowScope(text);
  const excludedColumns = extractExcludedColumns(text);
  const filters = extractFilters(text);
  const isExport = /\b(?:export|download|send\s+(?:me\s+)?(?:that|the|a)?\s*(?:list|report|file|data|table)|csv|tsv|xlsx|pdf|json)\b/i.test(text);
  const isSort = /\b(?:sort|order)\s+(?:the\s+)?(?:table|list|rows?|items?|records?|results?)?\s*by\s+[a-z0-9_\s]+/i.test(text);
  const isFilter = filters.length > 0 || /\bfilter\s+(?:the\s+)?(?:table|list|rows?|items?|records?)\b/i.test(text);
  const isVagueImprovement = VAGUE_CHANGE_RE.test(text);
  const concreteFeature = !isExport && !isVagueImprovement ? extractConcreteFeature(text) : null;

  let action: IntentAction = 'unknown';
  let target: string | null = null;

  if (isExport) {
    action = 'add_export';
    target = format ? `${format}_export` : (/\breport\b/i.test(text) ? 'report' : /\blist\b/i.test(text) ? 'list' : 'data_export');
  } else if (excludedColumns.length > 0 && !concreteFeature && !isSort && !isFilter) {
    action = 'remove_columns';
    target = 'column_visibility';
  } else if (isSort) {
    action = 'sort_view';
    target = 'table_sort';
  } else if (isFilter) {
    action = 'filter_view';
    target = 'table_filter';
  } else if (concreteFeature) {
    action = 'add_feature';
    target = concreteFeature;
  } else if (isVagueImprovement) {
    action = 'modify_view';
    target = null;
  }

  const effectiveScope: RowScope = rowScope === 'unspecified' && filters.length > 0 ? 'filtered_only' : rowScope;
  return {
    action,
    target,
    format,
    rowScope: effectiveScope,
    excludedColumns,
    filters,
    concreteFeature,
    isVagueImprovement,
  };
}

function evaluateAmbiguity(
  spec: Omit<IntentSpec, 'ambiguities' | 'needsClarification' | 'clarificationQuestion' | 'confidence'>,
): {
  ambiguities: string[];
  needsClarification: boolean;
  clarificationQuestion: string | null;
  confidence: number;
} {
  if (spec.action === 'cancel') {
    return { ambiguities: [], needsClarification: false, clarificationQuestion: null, confidence: 1 };
  }
  if (spec.action === 'unknown') {
    return {
      ambiguities: ['empty_or_unclear_request'],
      needsClarification: true,
      clarificationQuestion: 'What specific change should be made (for example an export format and row scope, filter, or UI control)?',
      confidence: 0.2,
    };
  }
  if (spec.action === 'modify_view' && !spec.target && spec.excludedColumns.length === 0 && spec.filters.length === 0) {
    return {
      ambiguities: ['underspecified_change'],
      needsClarification: true,
      clarificationQuestion: 'What specific change should be made (for example a layout update, new control, filter, or export format)?',
      confidence: 0.3,
    };
  }
  if (spec.action === 'add_export' || spec.action === 'update_export') {
    const hasFormat = spec.format !== null;
    const hasScope = spec.rowScope !== 'unspecified';
    const hasConstraint = spec.filters.length > 0 || spec.excludedColumns.length > 0;
    if (!hasFormat && !hasScope && !hasConstraint) {
      return {
        ambiguities: ['missing_export_format', 'missing_row_scope'],
        needsClarification: true,
        clarificationQuestion: 'Which format (for example CSV or JSON) and row scope (all rows or filtered rows only) should this export use?',
        confidence: 0.35,
      };
    }
  }
  const confidence = spec.correctionsApplied.length > 0 ? 0.88 : 0.92;
  return { ambiguities: [], needsClarification: false, clarificationQuestion: null, confidence };
}

export function parseIntent(transcript: string): IntentSpec {
  const cleaned = normalizeText(transcript);
  if (!cleaned) {
    const base = {
      action: 'unknown' as IntentAction,
      target: null,
      format: null,
      rowScope: 'unspecified' as RowScope,
      excludedColumns: [],
      filters: [],
      correctionsApplied: [],
      rawTranscript: transcript,
    };
    return { ...base, ...evaluateAmbiguity(base) };
  }

  if (isCancelCommand(cleaned)) {
    return {
      action: 'cancel',
      target: null,
      format: null,
      rowScope: 'unspecified',
      excludedColumns: [],
      filters: [],
      correctionsApplied: [],
      ambiguities: [],
      needsClarification: false,
      clarificationQuestion: null,
      confidence: 1,
      rawTranscript: transcript,
    };
  }

  const segments = splitSelfCorrectionClauses(cleaned);
  const first = parseSingleClause(segments[0].text);
  let action: IntentAction = first.action;
  let target: string | null = first.target;
  let format: ExportFormat | null = first.format;
  let rowScope: RowScope = first.rowScope;
  let excludedColumns: string[] = [...first.excludedColumns];
  let filters: IntentFilter[] = [...first.filters];
  const correctionsApplied: IntentCorrection[] = [];
  let lastClauseText = segments[0].text;

  for (let i = 1; i < segments.length; i += 1) {
    const seg = segments[i];
    const delta = parseSingleClause(seg.text);
    const marker = seg.marker ?? 'correction';

    if (delta.rowScope !== 'unspecified' && delta.rowScope !== rowScope) {
      correctionsApplied.push({
        field: 'rowScope',
        superseded: rowScope,
        resolvedTo: delta.rowScope,
        marker,
        supersededClause: lastClauseText,
        replacementClause: seg.text,
      });
      rowScope = delta.rowScope;
    }

    if (delta.format !== null && delta.format !== format) {
      correctionsApplied.push({
        field: 'format',
        superseded: format ?? 'unspecified',
        resolvedTo: delta.format,
        marker,
        supersededClause: lastClauseText,
        replacementClause: seg.text,
      });
      format = delta.format;
      target = `${delta.format}_export`;
      if (action === 'unknown') action = 'add_export';
    }

    if (delta.excludedColumns.length > 0) {
      const mergedCols = dedupeStrings([...excludedColumns, ...delta.excludedColumns]);
      correctionsApplied.push({
        field: 'excludedColumns',
        superseded: excludedColumns.join(',') || 'none',
        resolvedTo: mergedCols.join(','),
        marker,
        supersededClause: lastClauseText,
        replacementClause: seg.text,
      });
      excludedColumns = mergedCols;
    }

    if (delta.filters.length > 0) {
      filters = dedupeFilters([...filters, ...delta.filters]);
    }

    if (action === 'unknown' && delta.action !== 'unknown') {
      action = delta.action;
      target = delta.target ?? target;
    }
    lastClauseText = seg.text;
  }

  const assembled = {
    action,
    target,
    format,
    rowScope,
    excludedColumns,
    filters,
    correctionsApplied,
    rawTranscript: transcript,
  };
  return { ...assembled, ...evaluateAmbiguity(assembled) };
}

export function applyFollowUpIntent(prior: IntentSpec, transcript: string): IntentSpec {
  const cleaned = normalizeText(transcript);
  if (isCancelCommand(cleaned)) {
    return {
      ...prior,
      action: 'cancel',
      excludedColumns: [...prior.excludedColumns],
      filters: prior.filters.map((f) => ({ ...f })),
      correctionsApplied: prior.correctionsApplied.map((c) => ({ ...c })),
      ambiguities: [],
      needsClarification: false,
      clarificationQuestion: null,
      confidence: 1,
      rawTranscript: `${prior.rawTranscript} | ${transcript}`,
    };
  }

  const parsed = parseIntent(cleaned);
  const excludedColumns = dedupeStrings([...prior.excludedColumns, ...parsed.excludedColumns]);
  const filters = dedupeFilters([...prior.filters, ...parsed.filters]);
  const correctionsApplied = prior.correctionsApplied.map((c) => ({ ...c }));

  const explicitScope = /\b(?:all\s+rows?|filtered\s+(?:rows?|view|ones?)|selected\s+(?:rows?|ones?)|filtered_only|all_rows|selected_only)\b/i.test(cleaned);
  const rowScope = explicitScope && parsed.rowScope !== 'unspecified' ? parsed.rowScope : prior.rowScope;

  if (rowScope !== prior.rowScope) {
    correctionsApplied.push({
      field: 'rowScope',
      superseded: prior.rowScope,
      resolvedTo: rowScope,
      marker: 'follow_up',
      supersededClause: prior.rawTranscript,
      replacementClause: cleaned,
    });
  }

  const format = parsed.format ?? prior.format;
  const target = parsed.format ? `${parsed.format}_export` : prior.target;
  const action: IntentAction = prior.action !== 'unknown' ? prior.action : parsed.action;

  const merged = {
    action,
    target,
    format,
    rowScope,
    excludedColumns,
    filters,
    correctionsApplied,
    rawTranscript: `${prior.rawTranscript} | ${transcript}`,
  };
  return { ...merged, ...evaluateAmbiguity(merged) };
}

export function resolveClarification(
  prior: IntentSpec,
  reply: string,
  opts: ResolveClarificationOptions = {},
): ResolveClarificationResult {
  const cleaned = normalizeText(reply);
  if (isCancelCommand(cleaned)) {
    return {
      ok: true,
      cancelled: true,
      spec: {
        ...prior,
        action: 'cancel',
        excludedColumns: [...prior.excludedColumns],
        filters: prior.filters.map((f) => ({ ...f })),
        correctionsApplied: prior.correctionsApplied.map((c) => ({ ...c })),
        ambiguities: [],
        needsClarification: false,
        clarificationQuestion: null,
        confidence: 1,
        rawTranscript: `${prior.rawTranscript} | ${reply}`,
      },
    };
  }

  const delta = parseIntent(cleaned);
  const format = delta.format ?? prior.format;
  const rowScope = delta.rowScope !== 'unspecified' ? delta.rowScope : prior.rowScope;
  const excludedColumns = dedupeStrings([...prior.excludedColumns, ...delta.excludedColumns]);
  const filters = dedupeFilters([...prior.filters, ...delta.filters]);

  let action: IntentAction = prior.action;
  let target: string | null = prior.target;

  if (format) {
    target = `${format}_export`;
    if (action === 'unknown' || action === 'modify_view') action = 'add_export';
  } else if (delta.action !== 'unknown' && delta.action !== 'modify_view') {
    action = prior.action === 'add_export' ? prior.action : delta.action;
    target = delta.target ?? target;
  } else if (delta.target && !target) {
    target = delta.target;
  }

  const assembled = {
    action,
    target,
    format,
    rowScope,
    excludedColumns,
    filters,
    correctionsApplied: [
      ...prior.correctionsApplied.map((c) => ({ ...c })),
      ...delta.correctionsApplied.map((c) => ({ ...c })),
    ],
    rawTranscript: `${prior.rawTranscript} | ${reply}`,
  };
  const evalResult = evaluateAmbiguity(assembled);
  const merged: IntentSpec = { ...assembled, ...evalResult };

  if (!merged.needsClarification) {
    return { ok: true, cancelled: false, spec: merged };
  }

  const clarificationsUsed = opts.clarificationsUsed ?? 1;
  const maxClarifications = opts.maxClarifications ?? 1;
  if (clarificationsUsed >= maxClarifications) {
    return {
      ok: false,
      code: 'VOICE_CLARIFY_EXHAUSTED',
      spec: merged,
      reason: `Clarification budget exhausted (${clarificationsUsed}/${maxClarifications}) and intent remains unclear.`,
    };
  }
  return { ok: true, cancelled: false, spec: merged };
}
