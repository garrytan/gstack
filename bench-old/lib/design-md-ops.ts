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
    if (ch === '\\') {
      if (i === value.length - 1) return 'ends with a dangling backslash "\\\\"';
      i++;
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

const BLOCK_SCALAR_REST_RE = /^(?:(?:![^\s]*|&[^\s]+)\s+)*(?:[|>](?:[+-]\d*|\d+[+-]?)?)(?:\s+#.*)?$/;
const KEY_LINE_RE = /^([ ]*)(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)'|([^:\s#][^:#]*?))\s*:(?:\s(.*)|$)/;
const UNITLESS_NONZERO_NUM_RE = /^[-+]?(?:\d+\.?\d*|\.\d+)$/;

function normalizeYamlKey(raw: string, quote: '"' | "'" | null): string {
  if (quote === '"') return raw.replace(/\\(["\\])/g, '$1');
  if (quote === "'") return raw.replace(/''/g, "'");
  const trimmed = raw.trim();
  if (/^[-+]?(?:0[xXoObB][0-9a-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][-+]?\d+)?)$/.test(trimmed)) {
    try {
      const parsed = (Bun as unknown as { YAML: { parse(s: string): unknown } }).YAML.parse(trimmed);
      if (typeof parsed === 'number' && Number.isFinite(parsed)) return String(parsed);
    } catch { /* keep literal */ }
  }
  return trimmed;
}

interface FlowFrame {
  kind: '{' | '[';
  prefix: string;
  seen: Set<string>;
  expectingKey: boolean;
  lastKey: string;
  buf: string;
  bufQuote: '"' | "'" | null;
}

interface FlowScanState {
  stack: FlowFrame[];
  quote: '"' | "'" | null;
  escaped: boolean;
}

function advanceFlowScan(text: string, rootPrefix: string, state: FlowScanState, errors: LintDiagnostic[]): void {
  const { stack } = state;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const top = stack[stack.length - 1];
    if (state.quote !== null) {
      if (state.quote === '"') {
        if (state.escaped) { state.escaped = false; if (top?.kind === '{' && top.expectingKey) top.buf += '\\' + ch; continue; }
        if (ch === '\\') { state.escaped = true; continue; }
        if (ch === '"') { state.quote = null; continue; }
      } else {
        if (ch === "'" && text[i + 1] === "'") { if (top?.kind === '{' && top.expectingKey) top.buf += "''"; i++; continue; }
        if (ch === "'") { state.quote = null; continue; }
      }
      if (top?.kind === '{' && top.expectingKey) top.buf += ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(text[i - 1]))) break;
    if (ch === '"' || ch === "'") {
      state.quote = ch;
      if (top?.kind === '{' && top.expectingKey && top.buf === '') top.bufQuote = ch;
      continue;
    }
    if (ch === '{' || ch === '[') {
      const nextPrefix = !top ? rootPrefix : top.kind === '{' && top.lastKey ? (top.prefix ? `${top.prefix}.${top.lastKey}` : top.lastKey) : top.prefix;
      stack.push({ kind: ch, prefix: nextPrefix, seen: new Set(), expectingKey: ch === '{', lastKey: '', buf: '', bufQuote: null });
      continue;
    }
    if ((ch === '}' && top?.kind === '{') || (ch === ']' && top?.kind === '[')) { stack.pop(); continue; }
    if (!top) continue;
    if (ch === ',' && top.kind === '{') { top.expectingKey = true; top.buf = ''; top.bufQuote = null; top.lastKey = ''; continue; }
    if (ch === ':' && top.kind === '{' && top.expectingKey && (top.bufQuote !== null || i === text.length - 1 || /[\s,}\]\n]/.test(text[i + 1]))) {
      const key = normalizeYamlKey(top.buf, top.bufQuote);
      if (key !== '') {
        const fullPath = top.prefix ? `${top.prefix}.${key}` : key;
        if (top.seen.has(key)) {
          pushDiag(errors, 'error', 'duplicate-yaml-key', fullPath,
            `duplicate YAML key "${fullPath}" (later declaration silently overwrites earlier one)`);
        } else {
          top.seen.add(key);
        }
        top.lastKey = key;
      }
      top.expectingKey = false; top.buf = ''; top.bufQuote = null;
      continue;
    }
    if (top.kind === '{' && top.expectingKey && (top.buf !== '' || !/\s/.test(ch))) top.buf += ch;
  }
}

function scanUnclosedQuote(text: string, open: '"' | "'" | null): '"' | "'" | null {
  let q = open;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q === '"') {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') q = null;
    } else if (q === "'") {
      if (ch === "'" && text[i + 1] === "'") { i++; continue; }
      if (ch === "'") q = null;
    } else if (ch === '#') {
      if (i === 0 || /\s/.test(text[i - 1])) break;
    } else if (ch === '"' || ch === "'") {
      q = ch;
    }
  }
  return q;
}

/** Detect duplicate YAML mapping keys across block and flow mappings before Bun.YAML collapses them. */
function lintDuplicateYamlKeys(frontmatterText: string, errors: LintDiagnostic[]): void {
  const lines = frontmatterText.replace(/\r\n/g, '\n').split('\n');
  const frames: Array<{ indent: number; prefix: string; seen: Set<string> }> = [];
  const flow: FlowScanState = { stack: [], quote: null, escaped: false };
  let lastKey = null as { indent: number; fullPath: string } | null;
  let blockScalarIndent: number | null = null;
  let openQuote: '"' | "'" | null = null;

  const recordBlockKey = (keyIndent: number, key: string, rest: string, freshFramePrefix?: string) => {
    while (frames.length > 0 && frames[frames.length - 1].indent > keyIndent) frames.pop();
    if (freshFramePrefix !== undefined) {
      while (frames.length > 0 && frames[frames.length - 1].indent >= keyIndent) frames.pop();
      frames.push({ indent: keyIndent, prefix: freshFramePrefix, seen: new Set() });
    } else if (frames.length === 0 || frames[frames.length - 1].indent < keyIndent) {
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
    if (BLOCK_SCALAR_REST_RE.test(rest)) { blockScalarIndent = keyIndent; return; }
    const valRest = rest.replace(/^(?:(?:![^\s]*|&[^\s]+)\s+)+/, '');
    if (valRest.startsWith('{') || valRest.startsWith('[')) { advanceFlowScan(valRest, fullPath, flow, errors); return; }
    if (valRest.startsWith('"') || valRest.startsWith("'")) openQuote = scanUnclosedQuote(valRest, null);
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;
    if (blockScalarIndent !== null) {
      if (trimmed === '' || indent > blockScalarIndent) continue;
      blockScalarIndent = null;
    }
    if (openQuote !== null) { openQuote = scanUnclosedQuote(line, openQuote); continue; }
    if (flow.stack.length > 0) { advanceFlowScan(line, '', flow, errors); continue; }
    if (trimmed === '' || trimmed.startsWith('#')) continue;

    const seq = line.match(/^([ ]*)-(?:\s+(.*)|\s*)$/);
    if (seq) {
      const seqIndent = seq[1].length;
      const itemRest = (seq[2] ?? '').trim();
      while (frames.length > 0 && frames[frames.length - 1].indent > seqIndent) frames.pop();
      const seqPrefix = lastKey && lastKey.indent <= seqIndent ? lastKey.fullPath : (frames[frames.length - 1]?.prefix ?? '');
      lastKey = null;
      if (BLOCK_SCALAR_REST_RE.test(itemRest)) { blockScalarIndent = seqIndent; continue; }
      if (itemRest.startsWith('{') || itemRest.startsWith('[')) { advanceFlowScan(itemRest, seqPrefix, flow, errors); continue; }
      const afterDash = line.slice(seqIndent + 1);
      const itemKeyIndent = seqIndent + 1 + (afterDash.match(/^ +/)?.[0].length ?? 1);
      const itemKeyMatch = itemRest ? (' '.repeat(itemKeyIndent) + itemRest).match(KEY_LINE_RE) : null;
      if (itemKeyMatch) {
        const k = itemKeyMatch[2] !== undefined ? normalizeYamlKey(itemKeyMatch[2], '"') : itemKeyMatch[3] !== undefined ? normalizeYamlKey(itemKeyMatch[3], "'") : normalizeYamlKey(itemKeyMatch[4], null);
        recordBlockKey(itemKeyIndent, k, (itemKeyMatch[5] ?? '').trim(), seqPrefix);
      } else if (itemRest.startsWith('"') || itemRest.startsWith("'")) {
        openQuote = scanUnclosedQuote(itemRest, null);
      }
      continue;
    }

    const m = line.match(KEY_LINE_RE);
    if (!m) continue;
    const key = m[2] !== undefined ? normalizeYamlKey(m[2], '"') : m[3] !== undefined ? normalizeYamlKey(m[3], "'") : normalizeYamlKey(m[4], null);
    recordBlockKey(m[1].length, key, (m[5] ?? '').trim());
  }
}

function isUnitlessNonZero(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value) && value !== 0;
  if (typeof value === 'string') {
    const t = value.trim();
    return UNITLESS_NONZERO_NUM_RE.test(t) && Number(t) !== 0;
  }
  return false;
}

function requiresDimensionUnit(group: TokenGroup, propKey?: string): boolean {
  return group === 'spacing' || group === 'rounded' || (group === 'typography' && (propKey === 'fontSize' || propKey === 'letterSpacing'));
}

function lintScalarValue(path: string, value: unknown, group: TokenGroup, errors: LintDiagnostic[], propKey?: string): void {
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
  if (requiresDimensionUnit(group, propKey) && isUnitlessNonZero(value)) {
    const numStr = String(value).trim();
    pushDiag(errors, 'error', 'unitless-dimension', path,
      `${path} must include a CSS length unit such as "${numStr}px" or "${numStr}rem" (only 0 may be unitless)`);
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
      lintScalarValue(propPath, propVal, group, errors, propKey);
    }
  }
}

function lintTokenReferences(fm: Record<string, unknown>, errors: LintDiagnostic[]): void {
  const flat = tokensFlat(fm);
  const refToKeys = new Map<string, string[]>();
  const refSources: Array<{ path: string; group: TokenGroup; propKey?: string }> = [];
  const walk = (prefix: string, v: unknown, group: TokenGroup, depth: number) => {
    if (isPlainObject(v)) {
      for (const [k, x] of Object.entries(v)) walk(prefix ? `${prefix}.${k}` : k, x, group, depth + 1);
    } else if (typeof v === 'string') {
      const m = v.match(TOKEN_REF_RE);
      if (m) {
        const list = refToKeys.get(m[1]) ?? [];
        list.push(prefix);
        refToKeys.set(m[1], list);
        refSources.push({ path: prefix, group, propKey: depth >= 2 ? prefix.split('.').at(-1) : undefined });
      }
    }
  };
  for (const g of TOKEN_GROUPS) if (g in fm) walk(g, fm[g], g, 0);
  for (const err of flat.errors) {
    const target = err.match(/\{([a-zA-Z0-9_.-]+)\}/)?.[1];
    const sourceKey = target ? (refToKeys.get(target)?.shift() ?? '') : '';
    pushDiag(errors, 'error', 'invalid-token-ref', sourceKey, err);
  }
  for (const src of refSources) {
    const resolved = flat.tokens[src.path];
    if (resolved !== undefined && requiresDimensionUnit(src.group, src.propKey) && isUnitlessNonZero(resolved)) {
      pushDiag(errors, 'error', 'unitless-dimension', src.path,
        `${src.path} resolves to unitless value "${resolved}"; dimension tokens must include a CSS length unit (only 0 may be unitless)`);
    }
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
    const lowerKey = key.toLowerCase();
    const hintGroup = Object.hasOwn(GROUP_TYPO_HINTS, key)
      ? GROUP_TYPO_HINTS[key]
      : Object.hasOwn(GROUP_TYPO_HINTS, lowerKey) ? GROUP_TYPO_HINTS[lowerKey] : undefined;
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
  if (doc.unterminatedFrontmatter) {
    pushDiag(errors, 'error', 'frontmatter-unparsable', '', 'front matter is unterminated (missing closing ---)');
    return { valid: false, format: 'unknown', errors, warnings, diagnostics: errors };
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

export {
  extractDecisions,
  diffDesignMd,
  type DecisionEntry,
  type TokenDiffChange,
  type DesignMdDiffResult,
} from './design-md-diff';
