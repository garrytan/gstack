// lib/design-md-export.ts — deterministic Tailwind v4 CSS, Tailwind v3 JSON, and W3C DTCG 2025.10 exporters for DESIGN.md.
//
// Pure module: no I/O, no imports from scripts/. Re-exported from lib/design-md.ts.

import {
  TOKEN_GROUPS,
  tokensFlat,
  type DesignMdDoc,
  type TokenGroup,
} from './design-md';
import {
  METADATA_KEYS,
  TOKEN_REF_RE,
  isPlainObject,
  lintDesignMd,
  type LintDiagnostic,
} from './design-md-ops';

export const EXPORT_FORMATS = ['css-tailwind', 'json-tailwind', 'dtcg'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export interface UnmappedCategory {
  category: string;
  tokenCount: number;
  keys: string[];
}

export interface ExportResult {
  ok: boolean;
  format: ExportFormat;
  output: string;
  exportedCount: number;
  exportedGroups: TokenGroup[];
  unmapped: UnmappedCategory[];
  errors: LintDiagnostic[];
  warnings: string[];
}

export const DTCG_EXTENSION_KEY = 'ai.gstack.design-md';

const CSS_GENERIC_FAMILIES = new Set([
  'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy',
  'system-ui', 'ui-sans-serif', 'ui-serif', 'ui-monospace', 'ui-rounded',
]);

const DTCG_FONT_WEIGHT_KEYWORDS = new Set([
  'thin', 'hairline', 'extra-light', 'ultra-light', 'light', 'normal', 'regular', 'book',
  'medium', 'semi-bold', 'demi-bold', 'bold', 'extra-bold', 'ultra-bold', 'black', 'heavy',
  'extra-black', 'ultra-black',
]);

const dict = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

function toKebab(s: string): string {
  return s.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

function collectLeafKeys(prefix: string, v: unknown, out: string[]): void {
  if (isPlainObject(v)) {
    const entries = Object.entries(v);
    if (entries.length === 0) { out.push(prefix); return; }
    for (const [k, child] of entries) collectLeafKeys(`${prefix}.${k}`, child, out);
  } else {
    out.push(prefix);
  }
}

function findUnmappedCategories(fm: Record<string, unknown>): UnmappedCategory[] {
  const tokenGroupSet = new Set<string>(TOKEN_GROUPS);
  const unmapped: UnmappedCategory[] = [];
  for (const [key, val] of Object.entries(fm)) {
    if (METADATA_KEYS.has(key) || tokenGroupSet.has(key)) continue;
    const keys: string[] = [];
    collectLeafKeys(key, val, keys);
    unmapped.push({ category: key, tokenCount: keys.length, keys });
  }
  return unmapped;
}

/** Split comma-separated CSS lists while preserving quoted strings and parenthesized functions (e.g. var(--f, "Open Sans")). */
function splitTopLevelCommas(raw: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let depth = 0;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote !== null) {
      cur += ch;
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '(') { depth++; cur += ch; continue; }
    if (ch === ')') { depth = Math.max(0, depth - 1); cur += ch; continue; }
    if (ch === ',' && depth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function splitFontFamilies(raw: string): string[] {
  return splitTopLevelCommas(raw).map(part => {
    if ((part.startsWith('"') && part.endsWith('"')) || (part.startsWith("'") && part.endsWith("'"))) {
      return part.slice(1, -1);
    }
    return part;
  }).filter(Boolean);
}

/** Preserve CSS quotes around families with commas/delimiters so Tailwind v3's comma join stays valid CSS. */
function splitTailwindFontFamilies(raw: string): string[] {
  return splitTopLevelCommas(raw).map(part => {
    if ((part.startsWith('"') && part.endsWith('"')) || (part.startsWith("'") && part.endsWith("'"))) {
      const inner = part.slice(1, -1);
      return /[,;\\]/.test(inner) ? part : inner;
    }
    return part;
  }).filter(Boolean);
}

function formatCssFontFamily(raw: string): string {
  return splitTopLevelCommas(raw).map(t => {
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t;
    if (t.includes('(') || CSS_GENERIC_FAMILIES.has(t.toLowerCase()) || !/\s/.test(t)) return t;
    return JSON.stringify(t);
  }).join(', ');
}

// ── Tailwind v4 CSS @theme ───────────────────────────────────────────────────

function formatCssTailwind(
  fm: Record<string, unknown>,
  resolved: Record<string, string>,
): { output: string; count: number; groups: TokenGroup[]; errors: LintDiagnostic[] } {
  const themeLines: string[] = [];
  const rootLines: string[] = [];
  const groups: TokenGroup[] = [];
  const seenVars = new Map<string, string>();
  const errors: LintDiagnostic[] = [];
  let count = 0;

  const emitVar = (target: string[], varName: string, val: string, sourcePath: string) => {
    const prev = seenVars.get(varName);
    if (prev !== undefined) {
      errors.push({
        severity: 'error',
        code: 'css-var-collision',
        path: sourcePath,
        message: `CSS variable "${varName}" collides between "${prev}" and "${sourcePath}"`,
      });
      return;
    }
    seenVars.set(varName, sourcePath);
    target.push(`  ${varName}: ${val};`);
    count++;
  };

  if (isPlainObject(fm.colors) && Object.keys(fm.colors).length > 0) {
    groups.push('colors');
    themeLines.push('  /* colors */');
    for (const key of Object.keys(fm.colors)) {
      const val = resolved[`colors.${key}`];
      if (val !== undefined) emitVar(themeLines, `--color-${key}`, val, `colors.${key}`);
    }
  }

  if (isPlainObject(fm.typography) && Object.keys(fm.typography).length > 0) {
    groups.push('typography');
    themeLines.push('  /* typography */');
    for (const [role, roleObj] of Object.entries(fm.typography)) {
      if (!isPlainObject(roleObj)) continue;
      const hasFontSize = resolved[`typography.${role}.fontSize`] !== undefined;
      for (const prop of Object.keys(roleObj)) {
        const p = `typography.${role}.${prop}`;
        const val = resolved[p];
        if (val === undefined) continue;
        if (prop === 'fontFamily') emitVar(themeLines, `--font-${role}`, formatCssFontFamily(val), p);
        else if (prop === 'fontSize') emitVar(themeLines, `--text-${role}`, val, p);
        else if (!hasFontSize && prop === 'fontWeight') emitVar(themeLines, `--font-weight-${role}`, val, p);
        else if (!hasFontSize && prop === 'lineHeight') emitVar(themeLines, `--leading-${role}`, val, p);
        else if (!hasFontSize && prop === 'letterSpacing') emitVar(themeLines, `--tracking-${role}`, val, p);
        else emitVar(themeLines, `--text-${role}--${toKebab(prop)}`, val, p);
      }
    }
  }

  for (const [group, cssPrefix] of [['rounded', '--radius'], ['spacing', '--spacing']] as const) {
    const map = fm[group];
    if (!isPlainObject(map) || Object.keys(map).length === 0) continue;
    groups.push(group);
    themeLines.push(`  /* ${group} */`);
    for (const key of Object.keys(map)) {
      const val = resolved[`${group}.${key}`];
      if (val !== undefined) emitVar(themeLines, `${cssPrefix}-${key}`, val, `${group}.${key}`);
    }
  }

  if (isPlainObject(fm.components) && Object.keys(fm.components).length > 0) {
    groups.push('components');
    rootLines.push('  /* components */');
    for (const [comp, compObj] of Object.entries(fm.components)) {
      if (!isPlainObject(compObj)) continue;
      for (const prop of Object.keys(compObj)) {
        const p = `components.${comp}.${prop}`;
        const val = resolved[p];
        if (val !== undefined) emitVar(rootLines, `--component-${comp}--${toKebab(prop)}`, val, p);
      }
    }
  }

  const blocks = ['/* Generated by gstack-design-md export --format css-tailwind */'];
  if (themeLines.length > 0) blocks.push(`@theme {\n${themeLines.join('\n')}\n}`);
  if (rootLines.length > 0) blocks.push(`:root {\n${rootLines.join('\n')}\n}`);
  return { output: blocks.join('\n\n') + '\n', count, groups, errors };
}

// ── Tailwind v3 theme.extend JSON ────────────────────────────────────────────

function formatJsonTailwind(
  fm: Record<string, unknown>,
  resolved: Record<string, string>,
): { output: string; count: number; groups: TokenGroup[]; errors: LintDiagnostic[] } {
  const extend = dict<Record<string, unknown>>();
  const extensions = dict<Record<string, Record<string, string>>>();
  const groups: TokenGroup[] = [];
  let count = 0;

  for (const [group, twKey] of [['colors', 'colors'], ['rounded', 'borderRadius'], ['spacing', 'spacing']] as const) {
    const map = fm[group];
    if (!isPlainObject(map) || Object.keys(map).length === 0) continue;
    groups.push(group);
    const out = dict<string>();
    for (const key of Object.keys(map)) {
      const val = resolved[`${group}.${key}`];
      if (val !== undefined) { out[key] = val; count++; }
    }
    extend[twKey] = out;
  }

  if (isPlainObject(fm.typography) && Object.keys(fm.typography).length > 0) {
    groups.push('typography');
    for (const [role, roleObj] of Object.entries(fm.typography)) {
      if (!isPlainObject(roleObj)) continue;
      const roleVal = (prop: string) => resolved[`typography.${role}.${prop}`];
      const hasFontSize = roleVal('fontSize') !== undefined;
      const sizeOpts = dict<string>();
      for (const prop of Object.keys(roleObj)) {
        const val = roleVal(prop);
        if (val === undefined) continue;
        if (prop === 'fontFamily') {
          if (!('fontFamily' in extend)) extend.fontFamily = dict<unknown>();
          extend.fontFamily[role] = splitTailwindFontFamilies(val);
        } else if (prop !== 'fontSize') {
          if (hasFontSize && (prop === 'lineHeight' || prop === 'letterSpacing' || prop === 'fontWeight')) {
            sizeOpts[prop] = val;
          } else if (prop === 'fontWeight' || prop === 'lineHeight' || prop === 'letterSpacing') {
            if (!(prop in extend)) extend[prop] = dict<unknown>();
            extend[prop][role] = val;
          } else {
            if (!('typography' in extensions)) extensions.typography = dict<Record<string, string>>();
            if (!(role in extensions.typography)) extensions.typography[role] = dict<string>();
            extensions.typography[role][prop] = val;
          }
        }
        count++;
      }
      if (hasFontSize) {
        if (!('fontSize' in extend)) extend.fontSize = dict<unknown>();
        const sz = roleVal('fontSize')!;
        extend.fontSize[role] = Object.keys(sizeOpts).length > 0 ? [sz, sizeOpts] : sz;
      }
    }
  }

  if (isPlainObject(fm.components) && Object.keys(fm.components).length > 0) {
    groups.push('components');
    const comps = dict<Record<string, string>>();
    for (const [comp, compObj] of Object.entries(fm.components)) {
      if (!isPlainObject(compObj)) continue;
      const outComp = dict<string>();
      for (const prop of Object.keys(compObj)) {
        const val = resolved[`components.${comp}.${prop}`];
        if (val !== undefined) { outComp[prop] = val; count++; }
      }
      if (Object.keys(outComp).length > 0) comps[comp] = outComp;
    }
    if (Object.keys(comps).length > 0) extensions.components = comps;
  }

  const payload = dict<unknown>();
  const theme = dict<unknown>();
  theme.extend = extend;
  payload.theme = theme;
  if (Object.keys(extensions).length > 0) payload.extensions = extensions;
  return { output: JSON.stringify(payload, null, 2) + '\n', count, groups, errors: [] };
}

// ── W3C DTCG 2025.10 Converters ──────────────────────────────────────────────

interface DtcgColorValue {
  colorSpace: 'srgb' | 'hsl' | 'oklch' | 'oklab' | 'display-p3';
  components: Array<number | 'none'>;
  alpha?: number;
  hex?: string;
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
const toHex2 = (n: number) => Math.max(0, Math.min(255, Math.round(n * 255))).toString(16).padStart(2, '0');

function parseAlpha(raw: string): number | null {
  const t = raw.trim();
  if (t.endsWith('%')) {
    const n = Number(t.slice(0, -1));
    return Number.isFinite(n) && n >= 0 && n <= 100 ? round6(n / 100) : null;
  }
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? round6(n) : null;
}

function parseAngleDeg(raw: string): number | 'none' | null {
  const t = raw.trim().toLowerCase();
  if (t === 'none') return 'none';
  const m = t.match(/^([-+]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)?$/);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2] ?? 'deg';
  const deg = unit === 'rad' ? (n * 180) / Math.PI : unit === 'grad' ? n * 0.9 : unit === 'turn' ? n * 360 : n;
  const wrapped = round6(((deg % 360) + 360) % 360);
  return wrapped >= 360 ? 0 : wrapped;
}

/** Parse a CSS color string into a conforming DTCG 2025.10 Color object. */
export function parseDtcgColor(raw: string): DtcgColorValue | null {
  const s = raw.trim();
  const lower = s.toLowerCase();
  if (lower === 'transparent') return { colorSpace: 'srgb', components: [0, 0, 0], alpha: 0, hex: '#000000' };
  if (lower === 'white') return { colorSpace: 'srgb', components: [1, 1, 1], hex: '#ffffff' };
  if (lower === 'black') return { colorSpace: 'srgb', components: [0, 0, 0], hex: '#000000' };

  const hex = s.match(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/);
  if (hex) {
    let h = hex[1];
    if (h.length === 3 || h.length === 4) h = [...h].map(c => c + c).join('');
    const r = parseInt(h.slice(0, 2), 16) / 255;
    const g = parseInt(h.slice(2, 4), 16) / 255;
    const b = parseInt(h.slice(4, 6), 16) / 255;
    const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
    const out: DtcgColorValue = { colorSpace: 'srgb', components: [round6(r), round6(g), round6(b)], hex: `#${h.slice(0, 6).toLowerCase()}` };
    if (a < 1) out.alpha = round6(a);
    return out;
  }

  const fn = s.match(/^(rgba?|hsla?|oklch|oklab|color)\(([^()]+)\)$/i);
  if (!fn) return null;
  const name = fn[1].toLowerCase();
  const body = fn[2].trim();
  const [mainPart, alphaPart] = body.includes('/') ? body.split('/').map(p => p.trim()) : [body, undefined];
  let parts = mainPart.includes(',') ? mainPart.split(',').map(p => p.trim()) : mainPart.split(/\s+/);
  let alpha: number | undefined;
  if (alphaPart !== undefined) {
    const a = parseAlpha(alphaPart);
    if (a === null) return null;
    if (a < 1) alpha = a;
  } else if ((name === 'rgba' || name === 'hsla' || name === 'rgb' || name === 'hsl') && parts.length === 4) {
    const a = parseAlpha(parts[3]);
    if (a === null) return null;
    if (a < 1) alpha = a;
    parts = parts.slice(0, 3);
  }

  if (name === 'rgb' || name === 'rgba') {
    if (parts.length !== 3) return null;
    const comps: Array<number | 'none'> = [];
    for (const p of parts) {
      if (p.toLowerCase() === 'none') { comps.push('none'); continue; }
      const pct = p.endsWith('%');
      const n = Number(pct ? p.slice(0, -1) : p);
      if (!Number.isFinite(n)) return null;
      comps.push(round6(pct ? n / 100 : n / 255));
    }
    const allNum = comps.every((c): c is number => typeof c === 'number' && c >= 0 && c <= 1);
    const out: DtcgColorValue = { colorSpace: 'srgb', components: comps };
    if (alpha !== undefined) out.alpha = alpha;
    if (allNum) out.hex = `#${toHex2(comps[0] as number)}${toHex2(comps[1] as number)}${toHex2(comps[2] as number)}`;
    return out;
  }

  if (name === 'hsl' || name === 'hsla') {
    if (parts.length !== 3) return null;
    const h = parseAngleDeg(parts[0]);
    const sVal = parts[1].toLowerCase() === 'none' ? 'none' : Number(parts[1].replace(/%$/, ''));
    const lVal = parts[2].toLowerCase() === 'none' ? 'none' : Number(parts[2].replace(/%$/, ''));
    if (h === null || (typeof sVal === 'number' && !Number.isFinite(sVal)) || (typeof lVal === 'number' && !Number.isFinite(lVal))) return null;
    const out: DtcgColorValue = { colorSpace: 'hsl', components: [h, sVal, lVal] };
    if (alpha !== undefined) out.alpha = alpha;
    return out;
  }

  if (name === 'oklch' || name === 'oklab') {
    if (parts.length !== 3) return null;
    const parseL = (p: string): number | 'none' | null => {
      if (p.toLowerCase() === 'none') return 'none';
      const pct = p.endsWith('%');
      const n = Number(pct ? p.slice(0, -1) : p);
      return Number.isFinite(n) ? round6(pct ? n / 100 : n) : null;
    };
    const c0 = parseL(parts[0]);
    const c1 = parts[1].toLowerCase() === 'none' ? 'none' : Number(parts[1]);
    const c2 = name === 'oklch' ? parseAngleDeg(parts[2]) : (parts[2].toLowerCase() === 'none' ? 'none' : Number(parts[2]));
    if (c0 === null || c2 === null || (typeof c1 === 'number' && !Number.isFinite(c1)) || (typeof c2 === 'number' && !Number.isFinite(c2))) return null;
    const out: DtcgColorValue = { colorSpace: name, components: [c0, c1, c2] };
    if (alpha !== undefined) out.alpha = alpha;
    return out;
  }

  if (name === 'color' && parts.length === 4) {
    const space = parts[0].toLowerCase();
    if (space !== 'srgb' && space !== 'display-p3') return null;
    const comps: Array<number | 'none'> = [];
    for (const p of parts.slice(1)) {
      if (p.toLowerCase() === 'none') { comps.push('none'); continue; }
      const n = Number(p);
      if (!Number.isFinite(n)) return null;
      comps.push(round6(n));
    }
    const out: DtcgColorValue = { colorSpace: space, components: comps };
    if (alpha !== undefined) out.alpha = alpha;
    return out;
  }
  return null;
}

/** Parse a CSS dimension into a DTCG 2025.10 Dimension object ({ value, unit: "px" | "rem" }). */
export function parseDtcgDimension(raw: string): { value: number; unit: 'px' | 'rem' } | null {
  const s = raw.trim();
  if (s === '0') return { value: 0, unit: 'px' };
  const m = s.match(/^([-+]?(?:\d+\.?\d*|\.\d+))(px|rem)$/i);
  if (!m) return null;
  const value = Number(m[1]);
  return Number.isFinite(value) ? { value, unit: m[2].toLowerCase() as 'px' | 'rem' } : null;
}

function parseDtcgDuration(raw: string): { value: number; unit: 'ms' | 's' } | null {
  const m = raw.trim().match(/^([-+]?(?:\d+\.?\d*|\.\d+))(ms|s)$/i);
  if (!m) return null;
  const value = Number(m[1]);
  return Number.isFinite(value) ? { value, unit: m[2].toLowerCase() as 'ms' | 's' } : null;
}

function parseDtcgFontWeight(raw: string): number | string | null {
  const s = raw.trim();
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n >= 1 && n <= 1000 ? n : null;
  }
  const lower = s.toLowerCase();
  return DTCG_FONT_WEIGHT_KEYWORDS.has(lower) ? lower : null;
}

type DtcgConverted =
  | { kind: 'token'; token: { $value: unknown; $type: string } }
  | { kind: 'extension'; raw: unknown }
  | { kind: 'error'; message: string };

interface PendingDtcgAlias {
  sourcePath: string;
  targetPath: string;
  rawVal: string;
  allowedTypes: readonly string[];
  container: Record<string, unknown>;
  key: string;
}

function allowedTypesForProp(group: 'typography' | 'components', prop: string): readonly string[] | null {
  if (group === 'typography') {
    if (prop === 'fontFamily') return ['fontFamily'];
    if (prop === 'fontWeight') return ['fontWeight'];
    if (prop === 'fontSize' || prop === 'letterSpacing') return ['dimension'];
    if (prop === 'lineHeight') return ['number', 'dimension'];
    return null;
  }
  const lower = prop.toLowerCase();
  if (lower.includes('color') || lower === 'fill' || lower === 'stroke') return ['color'];
  if (lower === 'rounded' || /radius|padding|margin|width|height|offset|fontsize|^gap$/.test(lower)) return ['dimension'];
  if (lower === 'fontfamily') return ['fontFamily'];
  if (lower === 'fontweight') return ['fontWeight'];
  if (lower.includes('duration')) return ['duration'];
  return null;
}

function convertTypographyDtcg(prop: string, rawVal: unknown, resolvedVal: string): DtcgConverted {
  if (prop === 'fontFamily') {
    const list = splitFontFamilies(resolvedVal);
    return { kind: 'token', token: { $value: list.length === 1 ? list[0] : list, $type: 'fontFamily' } };
  }
  if (prop === 'fontWeight') {
    const w = parseDtcgFontWeight(resolvedVal);
    return w !== null
      ? { kind: 'token', token: { $value: w, $type: 'fontWeight' } }
      : { kind: 'error', message: `cannot represent fontWeight "${resolvedVal}" in DTCG 2025.10 (use 1-1000 or a standard weight keyword)` };
  }
  if (prop === 'fontSize' || prop === 'letterSpacing') {
    const dim = parseDtcgDimension(resolvedVal);
    return dim ? { kind: 'token', token: { $value: dim, $type: 'dimension' } } : { kind: 'extension', raw: rawVal };
  }
  if (prop === 'lineHeight') {
    if (/^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(resolvedVal.trim())) {
      return { kind: 'token', token: { $value: Number(resolvedVal.trim()), $type: 'number' } };
    }
    const dim = parseDtcgDimension(resolvedVal);
    return dim ? { kind: 'token', token: { $value: dim, $type: 'dimension' } } : { kind: 'extension', raw: rawVal };
  }
  return { kind: 'extension', raw: rawVal };
}

function convertComponentDtcg(prop: string, rawVal: unknown, resolvedVal: string): DtcgConverted {
  const lower = prop.toLowerCase();
  if (lower.includes('color') || lower === 'fill' || lower === 'stroke') {
    const col = parseDtcgColor(resolvedVal);
    return col
      ? { kind: 'token', token: { $value: col, $type: 'color' } }
      : { kind: 'error', message: `cannot represent color "${resolvedVal}" in DTCG 2025.10 color format` };
  }
  if (lower === 'rounded' || /radius|padding|margin|width|height|offset|fontsize|^gap$/.test(lower)) {
    const dim = parseDtcgDimension(resolvedVal);
    return dim ? { kind: 'token', token: { $value: dim, $type: 'dimension' } } : { kind: 'extension', raw: rawVal };
  }
  if (lower === 'fontfamily') {
    const list = splitFontFamilies(resolvedVal);
    return { kind: 'token', token: { $value: list.length === 1 ? list[0] : list, $type: 'fontFamily' } };
  }
  if (lower === 'fontweight') {
    const w = parseDtcgFontWeight(resolvedVal);
    return w !== null
      ? { kind: 'token', token: { $value: w, $type: 'fontWeight' } }
      : { kind: 'extension', raw: rawVal };
  }
  if (lower.includes('duration')) {
    const dur = parseDtcgDuration(resolvedVal);
    return dur ? { kind: 'token', token: { $value: dur, $type: 'duration' } } : { kind: 'extension', raw: rawVal };
  }
  return { kind: 'extension', raw: rawVal };
}

function resolvePendingDtcgAliases(
  pending: PendingDtcgAlias[],
  tokenTypes: Map<string, string>,
  errors: LintDiagnostic[],
): number {
  let remaining = pending;
  let resolvedCount = 0;
  let progressed = true;
  while (progressed && remaining.length > 0) {
    progressed = false;
    const next: PendingDtcgAlias[] = [];
    for (const item of remaining) {
      const targetType = tokenTypes.get(item.targetPath);
      if (targetType !== undefined && item.allowedTypes.includes(targetType)) {
        item.container[item.key] = { $value: item.rawVal, $type: targetType };
        tokenTypes.set(item.sourcePath, targetType);
        resolvedCount++;
        progressed = true;
      } else {
        next.push(item);
      }
    }
    remaining = next;
  }
  for (const item of remaining) {
    const targetType = tokenTypes.get(item.targetPath);
    const detail = targetType !== undefined
      ? `target "${item.targetPath}" has DTCG $type "${targetType}", expected ${item.allowedTypes.join(' or ')}`
      : `target "${item.targetPath}" is not emitted in the DTCG token tree (moved to $extensions or incompatible)`;
    errors.push({
      severity: 'error',
      code: 'unsupported-dtcg-value',
      path: item.sourcePath,
      message: `cannot export DTCG alias ${item.sourcePath} -> ${item.rawVal}: ${detail}`,
    });
  }
  return resolvedCount;
}

function formatDtcg(
  fm: Record<string, unknown>,
  resolved: Record<string, string>,
): { output: string; count: number; groups: TokenGroup[]; errors: LintDiagnostic[] } {
  const root = dict<unknown>();
  const groups: TokenGroup[] = [];
  const errors: LintDiagnostic[] = [];
  const tokenTypes = new Map<string, string>();
  const pendingAliases: PendingDtcgAlias[] = [];
  let count = 0;

  if (isPlainObject(fm.colors) && Object.keys(fm.colors).length > 0) {
    groups.push('colors');
    const out = dict<unknown>();
    for (const [key, rawVal] of Object.entries(fm.colors)) {
      const p = `colors.${key}`;
      const resVal = resolved[p];
      if (resVal === undefined) continue;
      if (typeof rawVal === 'string') {
        const ref = rawVal.match(TOKEN_REF_RE);
        if (ref) {
          out[key] = null;
          pendingAliases.push({ sourcePath: p, targetPath: ref[1], rawVal, allowedTypes: ['color'], container: out, key });
          continue;
        }
      }
      const col = parseDtcgColor(resVal);
      if (!col) {
        errors.push({ severity: 'error', code: 'unsupported-dtcg-value', path: p, message: `cannot represent ${p} ("${resVal}") as a DTCG 2025.10 color` });
        continue;
      }
      out[key] = { $value: col, $type: 'color' };
      tokenTypes.set(p, 'color');
      count++;
    }
    root.colors = out;
  }

  for (const group of ['rounded', 'spacing'] as const) {
    const map = fm[group];
    if (!isPlainObject(map) || Object.keys(map).length === 0) continue;
    groups.push(group);
    const out = dict<unknown>();
    for (const [key, rawVal] of Object.entries(map)) {
      const p = `${group}.${key}`;
      const resVal = resolved[p];
      if (resVal === undefined) continue;
      if (typeof rawVal === 'string') {
        const ref = rawVal.match(TOKEN_REF_RE);
        if (ref) {
          out[key] = null;
          pendingAliases.push({ sourcePath: p, targetPath: ref[1], rawVal, allowedTypes: ['dimension'], container: out, key });
          continue;
        }
      }
      const dim = parseDtcgDimension(resVal);
      if (!dim) {
        errors.push({ severity: 'error', code: 'unsupported-dtcg-value', path: p, message: `cannot represent ${p} ("${resVal}") as a DTCG 2025.10 dimension (only px and rem units are supported)` });
        continue;
      }
      out[key] = { $value: dim, $type: 'dimension' };
      tokenTypes.set(p, 'dimension');
      count++;
    }
    root[group] = out;
  }

  for (const group of ['typography', 'components'] as const) {
    const map = fm[group];
    if (!isPlainObject(map) || Object.keys(map).length === 0) continue;
    groups.push(group);
    const out = dict<Record<string, unknown>>();
    for (const [entryKey, entryObj] of Object.entries(map)) {
      if (!isPlainObject(entryObj)) continue;
      const entryOut = dict<unknown>();
      const extOut = dict<unknown>();
      for (const [prop, rawVal] of Object.entries(entryObj)) {
        const p = `${group}.${entryKey}.${prop}`;
        const resVal = resolved[p];
        if (resVal === undefined) continue;
        if (typeof rawVal === 'string') {
          const ref = rawVal.match(TOKEN_REF_RE);
          const allowed = ref ? allowedTypesForProp(group, prop) : null;
          if (ref && allowed) {
            entryOut[prop] = null;
            pendingAliases.push({ sourcePath: p, targetPath: ref[1], rawVal, allowedTypes: allowed, container: entryOut, key: prop });
            continue;
          }
        }
        const conv = group === 'typography'
          ? convertTypographyDtcg(prop, rawVal, resVal)
          : convertComponentDtcg(prop, rawVal, resVal);
        if (conv.kind === 'error') {
          errors.push({ severity: 'error', code: 'unsupported-dtcg-value', path: p, message: conv.message });
        } else if (conv.kind === 'token') {
          entryOut[prop] = conv.token;
          tokenTypes.set(p, conv.token.$type);
          count++;
        } else {
          extOut[prop] = conv.raw;
          count++;
        }
      }
      if (Object.keys(extOut).length > 0) {
        const extRoot = dict<unknown>();
        extRoot[DTCG_EXTENSION_KEY] = extOut;
        entryOut.$extensions = extRoot;
      }
      out[entryKey] = entryOut;
    }
    root[group] = out;
  }

  count += resolvePendingDtcgAliases(pendingAliases, tokenTypes, errors);
  return { output: JSON.stringify(root, null, 2) + '\n', count, groups, errors };
}

/** Export a valid open-format DESIGN.md to Tailwind v4 CSS, Tailwind v3 JSON, or W3C DTCG 2025.10 JSON. */
export function exportDesignMd(doc: DesignMdDoc | null, format: ExportFormat): ExportResult {
  const lint = lintDesignMd(doc);
  if (!lint.valid || !doc?.frontmatter) {
    return { ok: false, format, output: '', exportedCount: 0, exportedGroups: [], unmapped: [], errors: lint.errors, warnings: [] };
  }
  const fm = doc.frontmatter;
  const flat = tokensFlat(fm);
  const unmapped = findUnmappedCategories(fm);
  const warnings = unmapped.map(
    u => `unmapped token category "${u.category}" (${u.tokenCount} token${u.tokenCount === 1 ? '' : 's'}) was not exported`,
  );

  const built = format === 'css-tailwind'
    ? formatCssTailwind(fm, flat.tokens)
    : format === 'json-tailwind'
      ? formatJsonTailwind(fm, flat.tokens)
      : formatDtcg(fm, flat.tokens);

  if (built.errors.length > 0) {
    return { ok: false, format, output: '', exportedCount: 0, exportedGroups: [], unmapped, errors: built.errors, warnings };
  }

  const expectedCount = Object.keys(flat.tokens).length;
  if (built.count !== expectedCount) {
    throw new Error(`exportDesignMd invariant violation: expected ${expectedCount} tokens, exported ${built.count}`);
  }

  return { ok: true, format, output: built.output, exportedCount: built.count, exportedGroups: built.groups, unmapped, errors: [], warnings };
}
