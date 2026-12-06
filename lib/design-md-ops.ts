// lib/design-md-ops.ts — strict schema linting and update-mode diffing for DESIGN.md.
//
// Pure module: no I/O, no imports from scripts/. Re-exported from lib/design-md.ts
// alongside lib/design-md-export.ts and invoked by bin/gstack-design-md.ts.

import {
  TOKEN_GROUPS,
  detectFormat,
  tokensFlat,
  type DesignMdDoc,
  type DesignMdFormat,
  type TokenGroup,
} from './design-md';

/** Flat token key shape required for clean CSS/Tailwind/DTCG export. */
export const FLAT_TOKEN_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9-]*$/;

/** Allowed non-token top-level metadata keys in DESIGN.md YAML front matter. */
export const METADATA_KEYS = new Set(['name', 'description', 'version', 'author', 'license']);

export const TOKEN_REF_RE = /^\{([a-zA-Z0-9_.-]+)\}$/;

const GROUP_TYPO_HINTS: Record<string, TokenGroup> = {
  color: 'colors', colour: 'colors', colours: 'colors', palette: 'colors',
  font: 'typography', fonts: 'typography', type: 'typography',
  radius: 'rounded', radii: 'rounded', borderradius: 'rounded', 'border-radius': 'rounded',
  space: 'spacing', component: 'components',
};

const FLAT_SCALAR_GROUPS: readonly TokenGroup[] = ['colors', 'rounded', 'spacing'];
const NESTED_MAPPING_GROUPS: readonly TokenGroup[] = ['typography', 'components'];
const STANDALONE_PLACEHOLDER_RE = /^(?:tbd|todo|fixme|xxx|wip|pending|placeholder|n\/a|none\s+yet|unknown|\?{1,3})$/i;
const WORD_PLACEHOLDER_TOKEN_RE = /\b(?:TBD|TODO|FIXME)\b/i;
const WORD_PLACEHOLDER_META_RE = /\b(?:TBD|TODO|FIXME)\b/;
const HEX_PLACEHOLDER_RE = /^#(?:\.{2,}|x{3,8}|\?{3,8})$/i;
const TEMPLATE_PLACEHOLDER_RE = /^(?:\[[^\]]+\]|<[^>]+>)$|\{\{[^}]*\}\}/;

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function detectPlaceholder(
  value: unknown,
  isMetadata: boolean,
  group?: TokenGroup,
): { code: 'empty-token-value' | 'placeholder-value'; reason: string } | null {
  if (value === null || value === undefined) {
    const hint = group === 'colors' ? ' (remember to quote hex colors in YAML, e.g. "#F59E0B")' : '';
    return { code: 'empty-token-value', reason: `value is empty${hint}` };
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? null : { code: 'placeholder-value', reason: 'non-finite numeric value' };
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return { code: 'empty-token-value', reason: 'value is empty' };
  if (STANDALONE_PLACEHOLDER_RE.test(trimmed)) return { code: 'placeholder-value', reason: `placeholder value "${trimmed}"` };
  const wordRe = isMetadata ? WORD_PLACEHOLDER_META_RE : WORD_PLACEHOLDER_TOKEN_RE;
  if (wordRe.test(trimmed)) return { code: 'placeholder-value', reason: `contains placeholder marker in "${trimmed}"` };
  if (HEX_PLACEHOLDER_RE.test(trimmed)) return { code: 'placeholder-value', reason: `placeholder color "${trimmed}"` };
  if (TEMPLATE_PLACEHOLDER_RE.test(trimmed)) return { code: 'placeholder-value', reason: `template placeholder "${trimmed}"` };
  if (isMetadata ? /^(?:\.{3,}|…)$/.test(trimmed) : /\.{3,}|…/.test(trimmed)) {
    return { code: 'placeholder-value', reason: `ellipsis placeholder "${trimmed}"` };
  }
  return null;
}

/** Validate that a non-reference CSS token value cannot break an exported CSS declaration. */
export function findCssSyntaxIssue(value: unknown): string | null {
  if (typeof value !== 'string' || TOKEN_REF_RE.test(value)) return null;
  if (/[\r\n\x00]/.test(value)) return 'contains control or newline characters';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  const stack: string[] = [];

  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quote !== null) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === ';' || ch === '{' || ch === '}') return `contains disallowed CSS delimiter "${ch}"`;
    if (ch === '/' && value[i + 1] === '*') return 'contains CSS comment opener "/*"';
    if (ch === '*' && value[i + 1] === '/') return 'contains CSS comment closer "*/"';
    if (ch === '(' || ch === '[') { stack.push(ch); continue; }
    if (ch === ')' || ch === ']') {
      const expected = ch === ')' ? '(' : '[';
      if (stack.pop() !== expected) return `unbalanced "${ch}"`;
    }
  }
  if (quote !== null) return `unclosed ${quote} quote`;
  if (stack.length > 0) return `unclosed "${stack[stack.length - 1]}"`;
  return null;
}

// ── Strict Schema Linting ────────────────────────────────────────────────────

export type LintSeverity = 'error' | 'warning';

export interface LintDiagnostic {
  severity: LintSeverity;
  code: string;
  path: string;
  message: string;
  hint?: string;
}

export interface LintResult {
  valid: boolean;
  format: DesignMdFormat;
  errors: LintDiagnostic[];
  warnings: LintDiagnostic[];
  diagnostics: LintDiagnostic[];
}

function pushDiag(
  list: LintDiagnostic[],
  severity: LintSeverity,
  code: string,
  path: string,
  message: string,
  hint?: string,
): void {
  list.push(hint ? { severity, code, path, message, hint } : { severity, code, path, message });
}

function unescapeYamlKey(raw: string, quote: '"' | "'" | null): string {
  if (quote === '"') return raw.replace(/\\(["\\])/g, '$1');
  if (quote === "'") return raw.replace(/''/g, "'");
  return raw.trim();
}

/** Detect duplicate YAML mapping keys from raw front matter before Bun.YAML collapses them. */
function lintDuplicateYamlKeys(frontmatterText: string, errors: LintDiagnostic[]): void {
  const lines = frontmatterText.replace(/\r\n/g, '\n').split('\n');
  const frames: Array<{ indent: number; prefix: string; seen: Set<string> }> = [];
  let lastKey: { indent: number; fullPath: string } | null = null;
  let blockScalarIndent: number | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;
    if (blockScalarIndent !== null) {
      if (trimmed === '' || indent > blockScalarIndent) continue;
      blockScalarIndent = null;
    }
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    if (/^-(?:\s|$)/.test(trimmed)) {
      while (frames.length > 0 && frames[frames.length - 1].indent >= indent) frames.pop();
      lastKey = null;
      continue;
    }

    const m = line.match(/^([ ]*)(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)'|([^:\s#][^:#]*?))\s*:(?:\s(.*)|$)/);
    if (!m) continue;
    const keyIndent = m[1].length;
    const key = m[2] !== undefined ? unescapeYamlKey(m[2], '"') : m[3] !== undefined ? unescapeYamlKey(m[3], "'") : unescapeYamlKey(m[4], null);
    const rest = (m[5] ?? '').trim();

    while (frames.length > 0 && frames[frames.length - 1].indent > keyIndent) frames.pop();
    if (frames.length === 0 || frames[frames.length - 1].indent < keyIndent) {
      const prefix = lastKey && lastKey.indent < keyIndent ? lastKey.fullPath : '';
      frames.push({ indent: keyIndent, prefix, seen: new Set() });
    }
    const frame = frames[frames.length - 1];
    const fullPath = frame.prefix ? `${frame.prefix}.${key}` : key;
    if (frame.seen.has(key)) {
      pushDiag(errors, 'error', 'duplicate-yaml-key', fullPath,
        `duplicate YAML key "${fullPath}" (later declaration silently overwrites earlier one)`);
    } else {
      frame.seen.add(key);
    }
    lastKey = { indent: keyIndent, fullPath };
    if (/^[|>][+-]?\d*(?:\s+#.*)?$/.test(rest)) blockScalarIndent = keyIndent;
  }
}

function lintScalarValue(path: string, value: unknown, group: TokenGroup, errors: LintDiagnostic[]): void {
  if (isPlainObject(value)) {
    const stem = path.split('.').slice(1).join('-');
    pushDiag(errors, 'error', 'nested-token-not-allowed', path,
      `${group} token values must be flat scalars, not nested mappings`,
      `flatten nested keys with hyphens (e.g. "${stem}-500")`);
    return;
  }
  if (Array.isArray(value) || typeof value === 'boolean') {
    pushDiag(errors, 'error', 'invalid-token-value', path, `${group} token value must be a scalar string or number`);
    return;
  }
  if (group === 'colors' && typeof value === 'number') {
    pushDiag(errors, 'error', 'invalid-token-value', path, `${path} must be a color string (e.g. "#000000"), not a number`);
    return;
  }
  if ((group === 'spacing' || group === 'rounded') && typeof value === 'number' && value !== 0) {
    pushDiag(errors, 'error', 'unitless-dimension', path,
      `${path} must include a CSS length unit such as "${value}px" or "${value}rem" (only 0 may be unitless)`);
    return;
  }
  const ph = detectPlaceholder(value, false, group);
  if (ph) {
    pushDiag(errors, 'error', ph.code, path, `${path}: ${ph.reason}`);
    return;
  }
  const cssIssue = findCssSyntaxIssue(value);
  if (cssIssue) {
    pushDiag(errors, 'error', 'invalid-token-value', path, `${path} ${cssIssue}; cannot export cleanly to CSS`);
  }
}

function lintFlatGroup(group: TokenGroup, value: unknown, errors: LintDiagnostic[], warnings: LintDiagnostic[]): void {
  if (!isPlainObject(value)) {
    pushDiag(errors, 'error', 'group-not-mapping', group, `${group} must be a key-value mapping, not a scalar or array`);
    return;
  }
  const entries = Object.entries(value);
  if (entries.length === 0) {
    pushDiag(warnings, 'warning', 'empty-token-group', group, `${group} mapping is empty`);
    return;
  }
  for (const [key, item] of entries) {
    const tokenPath = `${group}.${key}`;
    if (!FLAT_TOKEN_KEY_RE.test(key)) {
      pushDiag(errors, 'error', 'invalid-token-key', tokenPath,
        `token key "${key}" must match ^[a-zA-Z0-9][a-zA-Z0-9-]*$ (no dots, spaces, or underscores)`);
    }
    lintScalarValue(tokenPath, item, group, errors);
  }
}

function lintNestedGroup(group: TokenGroup, value: unknown, errors: LintDiagnostic[], warnings: LintDiagnostic[]): void {
  if (!isPlainObject(value)) {
    pushDiag(errors, 'error', 'group-not-mapping', group, `${group} must be a mapping, not a scalar or array`);
    return;
  }
  const entries = Object.entries(value);
  if (entries.length === 0) {
    pushDiag(warnings, 'warning', 'empty-token-group', group, `${group} mapping is empty`);
    return;
  }
  for (const [entryKey, entryVal] of entries) {
    const entryPath = `${group}.${entryKey}`;
    if (!FLAT_TOKEN_KEY_RE.test(entryKey)) {
      pushDiag(errors, 'error', 'invalid-token-key', entryPath,
        `key "${entryKey}" must match ^[a-zA-Z0-9][a-zA-Z0-9-]*$ (no dots, spaces, or underscores)`);
    }
    if (!isPlainObject(entryVal)) {
      if (group === 'typography') {
        const nullishOrArr = entryVal === null || entryVal === undefined || Array.isArray(entryVal);
        pushDiag(errors, 'error', nullishOrArr ? 'invalid-typography-role' : 'scalar-typography-role', entryPath,
          nullishOrArr
            ? `${entryPath} must be a mapping of typography properties (e.g. fontFamily, fontSize)`
            : `${entryPath} is a scalar (${JSON.stringify(String(entryVal))}); use a mapping such as ${entryPath}.fontFamily: ${JSON.stringify(String(entryVal))}`);
      } else {
        pushDiag(errors, 'error', 'scalar-component-entry', entryPath,
          `${entryPath} must be a mapping of component properties, not a scalar or array`);
      }
      continue;
    }
    const propEntries = Object.entries(entryVal);
    if (propEntries.length === 0) {
      pushDiag(errors, 'error', 'empty-mapping', entryPath, `${entryPath} is an empty mapping`);
      continue;
    }
    for (const [propKey, propVal] of propEntries) {
      const propPath = `${entryPath}.${propKey}`;
      if (!FLAT_TOKEN_KEY_RE.test(propKey)) {
        pushDiag(errors, 'error', 'invalid-token-key', propPath,
          `property key "${propKey}" must match ^[a-zA-Z0-9][a-zA-Z0-9-]*$`);
      }
      lintScalarValue(propPath, propVal, group, errors);
    }
  }
}

function lintTokenReferences(fm: Record<string, unknown>, errors: LintDiagnostic[]): void {
  const flat = tokensFlat(fm);
  if (flat.errors.length === 0) return;
  const refToKeys = new Map<string, string[]>();
  const walk = (prefix: string, v: unknown) => {
    if (isPlainObject(v)) {
      for (const [k, x] of Object.entries(v)) walk(prefix ? `${prefix}.${k}` : k, x);
    } else if (typeof v === 'string') {
      const m = v.match(TOKEN_REF_RE);
      if (m) {
        const list = refToKeys.get(m[1]) ?? [];
        list.push(prefix);
        refToKeys.set(m[1], list);
      }
    }
  };
  for (const g of TOKEN_GROUPS) if (g in fm) walk(g, fm[g]);
  for (const err of flat.errors) {
    const target = err.match(/\{([a-zA-Z0-9_.-]+)\}/)?.[1];
    const sourceKey = target ? (refToKeys.get(target)?.shift() ?? '') : '';
    pushDiag(errors, 'error', 'invalid-token-ref', sourceKey, err);
  }
}

function lintMetadataAndTopLevel(fm: Record<string, unknown>, errors: LintDiagnostic[], warnings: LintDiagnostic[]): void {
  if (!('name' in fm)) {
    pushDiag(warnings, 'warning', 'missing-name', 'name', 'front matter has no "name" field');
  } else {
    const ph = detectPlaceholder(fm.name, true);
    if (ph) pushDiag(errors, 'error', ph.code, 'name', `name: ${ph.reason}`);
    else if (typeof fm.name !== 'string') pushDiag(errors, 'error', 'invalid-metadata-value', 'name', 'name must be a string');
  }
  if ('description' in fm) {
    const ph = detectPlaceholder(fm.description, true);
    if (ph) pushDiag(errors, 'error', ph.code, 'description', `description: ${ph.reason}`);
    else if (typeof fm.description !== 'string') pushDiag(errors, 'error', 'invalid-metadata-value', 'description', 'description must be a string');
  }
  const tokenGroupSet = new Set<string>(TOKEN_GROUPS);
  for (const key of Object.keys(fm)) {
    if (METADATA_KEYS.has(key) || tokenGroupSet.has(key)) continue;
    const hintGroup = GROUP_TYPO_HINTS[key] ?? GROUP_TYPO_HINTS[key.toLowerCase()];
    pushDiag(warnings, 'warning', 'unknown-top-level-key', key,
      `top-level key "${key}" is not one of the five open DESIGN.md token groups`,
      hintGroup ? `did you mean "${hintGroup}"?` : undefined);
  }
}

function lintBodySections(doc: DesignMdDoc, warnings: LintDiagnostic[]): void {
  if (doc.sections.length === 0) {
    pushDiag(warnings, 'warning', 'missing-sections', '', 'document has no ## sections in markdown body');
    return;
  }
  const seen = new Set<string>();
  for (const s of doc.sections) {
    const display = s.canonical ?? s.heading;
    const key = display.trim().toLowerCase();
    if (seen.has(key)) {
      pushDiag(warnings, 'warning', 'duplicate-section', `section:${display}`, `duplicate section "## ${display}"`);
    }
    seen.add(key);
  }
}

/** Strict open-format DESIGN.md schema linter. */
export function lintDesignMd(doc: DesignMdDoc | null): LintResult {
  const errors: LintDiagnostic[] = [];
  const warnings: LintDiagnostic[] = [];
  const detected = detectFormat(doc);

  if (!doc) {
    pushDiag(errors, 'error', 'file-missing', '', 'DESIGN.md file does not exist');
    return { valid: false, format: detected.format, errors, warnings, diagnostics: errors };
  }
  if (doc.frontmatterText === null) {
    const legacy = detected.format === 'legacy';
    pushDiag(errors, 'error', legacy ? 'not-spec-format' : 'missing-frontmatter', '',
      legacy
        ? 'file is in legacy format (no YAML front matter); convert to spec format or keep legacy with check'
        : 'missing YAML front matter (--- ... ---)');
    return { valid: false, format: detected.format, errors, warnings, diagnostics: errors };
  }
  if (doc.frontmatter === null) {
    pushDiag(errors, 'error', 'frontmatter-unparsable', '', `front matter does not parse: ${doc.frontmatterError ?? 'unknown error'}`);
    return { valid: false, format: detected.format, errors, warnings, diagnostics: errors };
  }
  if (detected.code === 'ambiguous') {
    pushDiag(errors, 'error', 'ambiguous-format', '', detected.reason ?? 'legacy headings and front matter are both present');
  }

  lintDuplicateYamlKeys(doc.frontmatterText, errors);
  const fm = doc.frontmatter;
  if (!TOKEN_GROUPS.some(g => g in fm)) {
    pushDiag(errors, 'error', 'no-token-groups', '',
      `front matter defines none of the five token groups (${TOKEN_GROUPS.join(', ')})`);
  }

  lintMetadataAndTopLevel(fm, errors, warnings);
  for (const g of FLAT_SCALAR_GROUPS) if (g in fm) lintFlatGroup(g, fm[g], errors, warnings);
  for (const g of NESTED_MAPPING_GROUPS) if (g in fm) lintNestedGroup(g, fm[g], errors, warnings);
  lintTokenReferences(fm, errors);
  lintBodySections(doc, warnings);

  return { valid: errors.length === 0, format: detected.format, errors, warnings, diagnostics: [...errors, ...warnings] };
}

// ── Update-Mode Decision-Preservation Diffing ────────────────────────────────

export interface DecisionEntry {
  decision: string;
  date?: string;
  rationale: string;
}

export interface TokenDiffChange {
  key: string;
  previousValue: string;
  value: string;
  previousRaw?: string;
  raw?: string;
}

export interface DesignMdDiffResult {
  hasChanges: boolean;
  hasDrops: boolean;
  errors: string[];
  tokens: {
    added: Array<{ key: string; value: string }>;
    changed: TokenDiffChange[];
    removed: Array<{ key: string; previousValue: string }>;
  };
  sections: {
    added: string[];
    changed: string[];
    removed: string[];
  };
  decisions: {
    added: DecisionEntry[];
    changed: Array<{ decision: string; previousRationale: string; rationale: string; previousDate?: string; date?: string }>;
    removed: DecisionEntry[];
  };
}

const DECISIONS_HEADING_RE = /^(?:design\s+)?decisions?(?:\s+log)?(?:\s*[:(—–-].*)?$/i;
const DATE_LIKE_RE = /^\d{4}-\d{2}-\d{2}$/;

function splitMarkdownRow(line: string): string[] {
  const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return inner.split(/(?<!\\)\|/).map(c => c.replace(/\\\|/g, '|').trim());
}

function isTableSeparatorRow(line: string): boolean {
  if (!line.includes('|')) return false;
  const cols = splitMarkdownRow(line);
  return cols.length >= 2 && cols.every(c => /^:?-{1,}:?$/.test(c));
}

function parseTableHeader(cols: string[]): { dateCol: number; decisionCol: number; rationaleCol: number } {
  const lower = cols.map(c => c.toLowerCase());
  const dateCol = lower.indexOf('date');
  let decisionCol = lower.indexOf('decision');
  let rationaleCol = lower.indexOf('rationale');
  if (decisionCol === -1) decisionCol = dateCol === 0 ? 1 : 0;
  if (rationaleCol === -1) {
    rationaleCol = cols.findIndex((_, idx) => idx !== dateCol && idx !== decisionCol);
    if (rationaleCol === -1) rationaleCol = decisionCol + 1;
  }
  return { dateCol, decisionCol, rationaleCol };
}

function rowToDecision(cols: string[], dateCol: number, decisionCol: number, rationaleCol: number): DecisionEntry | null {
  if (cols.length === 0 || cols.every(c => !c)) return null;
  if (dateCol >= 0 || (decisionCol === 0 && rationaleCol === 1 && cols.length >= 3 && DATE_LIKE_RE.test(cols[0]))) {
    const dIdx = dateCol >= 0 ? dateCol : 0;
    const decIdx = dateCol >= 0 ? decisionCol : 1;
    const ratIdx = dateCol >= 0 ? rationaleCol : 2;
    const decision = (cols[decIdx] ?? '').trim();
    if (!decision) return null;
    const date = (cols[dIdx] ?? '').trim();
    const rationale = (cols[ratIdx] ?? '').trim();
    return { ...(date ? { date } : {}), decision, rationale };
  }
  const decision = (cols[decisionCol] ?? '').trim();
  if (!decision) return null;
  const rationale = (cols[rationaleCol] ?? '').trim();
  return { decision, rationale };
}

/** Extract recorded design decisions from Decisions Log sections (piped/pipeless tables or bullet lists). */
export function extractDecisions(doc: DesignMdDoc): DecisionEntry[] {
  const entries: DecisionEntry[] = [];
  for (const s of doc.sections) {
    if (!DECISIONS_HEADING_RE.test(s.heading.trim())) continue;
    const lines = s.body.replace(/\r\n/g, '\n').split('\n');
    let fence: string | null = null;
    let inTable = false;
    let dateCol = -1;
    let decisionCol = 0;
    let rationaleCol = 1;

    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i];
      const f = rawLine.match(/^(```|~~~)/);
      if (f && fence === null) { fence = f[1]; continue; }
      if (fence !== null) { if (rawLine.startsWith(fence)) fence = null; continue; }
      const line = rawLine.trim();
      if (!line) { inTable = false; dateCol = -1; decisionCol = 0; rationaleCol = 1; continue; }

      const nextTrimmed = i + 1 < lines.length ? lines[i + 1].trim() : '';
      if (!inTable && line.includes('|') && isTableSeparatorRow(nextTrimmed)) {
        ({ dateCol, decisionCol, rationaleCol } = parseTableHeader(splitMarkdownRow(line)));
        inTable = true;
        i++;
        continue;
      }

      if (inTable && line.includes('|')) {
        if (isTableSeparatorRow(line)) continue;
        const entry = rowToDecision(splitMarkdownRow(line), dateCol, decisionCol, rationaleCol);
        if (entry) entries.push(entry);
        continue;
      }

      if (line.startsWith('|')) {
        if (isTableSeparatorRow(line)) { inTable = true; continue; }
        const cols = splitMarkdownRow(line);
        const lower = cols.map(c => c.toLowerCase());
        if (!inTable && (lower.includes('decision') || lower.includes('rationale') || lower[0] === 'date')) {
          ({ dateCol, decisionCol, rationaleCol } = parseTableHeader(cols));
          continue;
        }
        const entry = rowToDecision(cols, dateCol, decisionCol, rationaleCol);
        if (entry) entries.push(entry);
        continue;
      }

      inTable = false;
      dateCol = -1; decisionCol = 0; rationaleCol = 1;
      const bullet = line.match(/^[-*]\s+(.+)$/);
      if (!bullet) continue;
      const body = bullet[1].trim();
      const bold = body.match(/^\*\*(.+?)\*\*:?\s*(.*)$/);
      if (bold) {
        const head = bold[1].trim().replace(/:$/, '');
        const dateSplit = head.match(/^(\d{4}-\d{2}-\d{2})\s*[—–:-]\s*(.+)$/);
        entries.push(dateSplit
          ? { date: dateSplit[1], decision: dateSplit[2].trim(), rationale: bold[2].trim() }
          : { decision: head, rationale: bold[2].trim() });
      } else {
        entries.push({ decision: body, rationale: '' });
      }
    }
  }
  return entries;
}

function extractRawTokens(fm: Record<string, unknown> | null): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  if (!fm) return out;
  const walk = (prefix: string, v: unknown) => {
    if (isPlainObject(v)) {
      for (const [k, x] of Object.entries(v)) walk(prefix ? `${prefix}.${k}` : k, x);
    } else if (v !== null && v !== undefined && !Array.isArray(v)) {
      out[prefix] = String(v);
    }
  };
  for (const g of TOKEN_GROUPS) if (g in fm) walk(g, fm[g]);
  return out;
}

function indexDecisions(entries: DecisionEntry[]): Map<string, DecisionEntry> {
  const map = new Map<string, DecisionEntry>();
  const counts = new Map<string, number>();
  for (const e of entries) {
    const base = e.decision.trim().toLowerCase();
    const n = (counts.get(base) ?? 0) + 1;
    counts.set(base, n);
    map.set(n === 1 ? base : `${base}#${n}`, e);
  }
  return map;
}

function indexSections(doc: DesignMdDoc): Map<string, { heading: string; body: string }> {
  const map = new Map<string, { heading: string; body: string }>();
  const counts = new Map<string, number>();
  for (const s of doc.sections) {
    const display = s.canonical ?? s.heading.trim();
    const base = display.toLowerCase();
    const n = (counts.get(base) ?? 0) + 1;
    counts.set(base, n);
    map.set(n === 1 ? base : `${base}#${n}`, { heading: display, body: s.body.replace(/\r\n/g, '\n').trim() });
  }
  return map;
}

/** Compare two DESIGN.md documents across tokens (raw + resolved), sections, and Decisions Log entries. */
export function diffDesignMd(prev: DesignMdDoc, next: DesignMdDoc): DesignMdDiffResult {
  const errors: string[] = [];
  if (prev.frontmatterText !== null && prev.frontmatter === null) {
    errors.push(`previous front matter does not parse: ${prev.frontmatterError ?? 'unknown error'}`);
  }
  if (next.frontmatterText !== null && next.frontmatter === null) {
    errors.push(`next front matter does not parse: ${next.frontmatterError ?? 'unknown error'}`);
  }

  const prevResolved = tokensFlat(prev.frontmatter).tokens;
  const nextResolved = tokensFlat(next.frontmatter).tokens;
  const prevRaw = extractRawTokens(prev.frontmatter);
  const nextRaw = extractRawTokens(next.frontmatter);
  const allTokenKeys = [...new Set([
    ...Object.keys(prevRaw), ...Object.keys(nextRaw),
    ...Object.keys(prevResolved), ...Object.keys(nextResolved),
  ])].sort();

  const tokensAdded: Array<{ key: string; value: string }> = [];
  const tokensChanged: TokenDiffChange[] = [];
  const tokensRemoved: Array<{ key: string; previousValue: string }> = [];

  for (const key of allTokenKeys) {
    const hasPrev = key in prevRaw || key in prevResolved;
    const hasNext = key in nextRaw || key in nextResolved;
    const pVal = key in prevResolved ? prevResolved[key] : prevRaw[key];
    const nVal = key in nextResolved ? nextResolved[key] : nextRaw[key];
    if (!hasPrev && hasNext) {
      tokensAdded.push({ key, value: nVal });
    } else if (hasPrev && !hasNext) {
      tokensRemoved.push({ key, previousValue: pVal });
    } else if (key in prevResolved && !(key in nextResolved)) {
      tokensRemoved.push({ key, previousValue: prevResolved[key] });
    } else if (pVal !== nVal || prevRaw[key] !== nextRaw[key]) {
      const rawChanged = prevRaw[key] !== nextRaw[key];
      tokensChanged.push({
        key,
        previousValue: pVal,
        value: nVal,
        ...(rawChanged ? { previousRaw: prevRaw[key], raw: nextRaw[key] } : {}),
      });
    }
  }

  const prevSections = indexSections(prev);
  const nextSections = indexSections(next);
  const sectionsAdded: string[] = [];
  const sectionsChanged: string[] = [];
  const sectionsRemoved: string[] = [];

  for (const [k, s] of nextSections) {
    const old = prevSections.get(k);
    if (!old) sectionsAdded.push(s.heading);
    else if (old.body !== s.body) sectionsChanged.push(s.heading);
  }
  for (const [k, s] of prevSections) if (!nextSections.has(k)) sectionsRemoved.push(s.heading);

  const prevDec = indexDecisions(extractDecisions(prev));
  const nextDec = indexDecisions(extractDecisions(next));
  const decisionsAdded: DecisionEntry[] = [];
  const decisionsChanged: Array<{ decision: string; previousRationale: string; rationale: string; previousDate?: string; date?: string }> = [];
  const decisionsRemoved: DecisionEntry[] = [];

  for (const [k, d] of nextDec) {
    const old = prevDec.get(k);
    if (!old) decisionsAdded.push(d);
    else if (old.rationale !== d.rationale || old.date !== d.date) {
      decisionsChanged.push({
        decision: d.decision, previousRationale: old.rationale, rationale: d.rationale,
        ...(old.date !== undefined ? { previousDate: old.date } : {}),
        ...(d.date !== undefined ? { date: d.date } : {}),
      });
    }
  }
  for (const [k, d] of prevDec) if (!nextDec.has(k)) decisionsRemoved.push(d);

  const hasDrops = tokensRemoved.length > 0 || sectionsRemoved.length > 0 || decisionsRemoved.length > 0;
  const hasChanges = hasDrops
    || tokensAdded.length > 0 || tokensChanged.length > 0
    || sectionsAdded.length > 0 || sectionsChanged.length > 0
    || decisionsAdded.length > 0 || decisionsChanged.length > 0;

  return {
    hasChanges,
    hasDrops,
    errors,
    tokens: { added: tokensAdded, changed: tokensChanged, removed: tokensRemoved },
    sections: { added: sectionsAdded, changed: sectionsChanged, removed: sectionsRemoved },
    decisions: { added: decisionsAdded, changed: decisionsChanged, removed: decisionsRemoved },
  };
}
