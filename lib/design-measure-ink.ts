/**
 * Semantic ink role resolution (body_ink vs muted_ink) and artifact body-ink
 * extraction for gstack-design-measure. Pure, deterministic, zero third-party
 * dependencies.
 */
import { parseColor } from './design-lint/color';
import { buildTokens, parseCss, resolveVars } from './design-lint/css';

export interface InkRoles {
  body_ink: string | null;
  muted_ink: string | null;
}

export interface InferInkRolesInput {
  background?: string | null;
  bodyColor?: string | null;
  ink?: ReadonlyArray<{ value?: unknown; weight?: unknown }>;
  fill?: ReadonlyArray<{ value?: unknown; weight?: unknown }>;
  vars?: readonly string[];
}

const EXCLUDED_VAR_PART_RE = /(?:muted|secondary|subtle|dim|faint|soft|quiet|tertiary|light|accent|inv|inverse|on[-_]|placeholder|disabled|link|error|danger|warn|success|border|rule|line|bg|background|surface|fill|font|size|weight|align|transform|decoration|shadow|wrap|overflow|indent|spacing)/i;
const PRIMARY_INK_VAR_RE = /^--(?:(?:color|brand|theme|body|main|primary|default|base)[-_])?(?:ink|text|fg|foreground)(?:[-_](?:primary|main|body|base|default|strong|1))?$/i;
const MUTED_INK_VAR_RE = /^--(?:(?:color|brand|theme)[-_])?(?:(?:ink|text|fg|foreground)[-_](?:muted|secondary|subtle|dim|faint|soft|quiet|tertiary|2)|(?:muted|secondary|subtle)[-_](?:ink|text|fg|foreground)|muted)$/i;
const NON_COLOR_VAR_RE = /(?:font|size|weight|align|transform|decoration|shadow|wrap|overflow|indent|spacing|bg|background|surface|fill|border|rule|line)/i;

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

export function toSolidHex(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /@\s*\d+(?:\.\d+)?%/.test(trimmed)) return null;
  const parsed = parseColor(trimmed);
  if (!parsed || parsed.alpha < 0.99) return null;
  const r = clampByte(parsed.r * 255);
  const g = clampByte(parsed.g * 255);
  const b = clampByte(parsed.b * 255);
  return '#' + [r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('');
}

function hexToRgb(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function srgbToLinear(v: number): number {
  const s = v / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(hex: string): number {
  const rgb = hexToRgb(hex);
  if (!rgb) return 0;
  return 0.2126 * srgbToLinear(rgb[0]) + 0.7152 * srgbToLinear(rgb[1]) + 0.0722 * srgbToLinear(rgb[2]);
}

export function contrastRatio(hexA: string, hexB: string): number {
  const la = relativeLuminance(hexA);
  const lb = relativeLuminance(hexB);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function hexToLabSimple(hex: string): [number, number, number] {
  const rgb = hexToRgb(hex);
  if (!rgb) return [0, 0, 0];
  const r = srgbToLinear(rgb[0]), g = srgbToLinear(rgb[1]), b = srgbToLinear(rgb[2]);
  const x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047;
  const y = 0.2126729 * r + 0.7151522 * g + 0.0721750 * b;
  const z = (0.0193339 * r + 0.1191920 * g + 0.9503041 * b) / 1.08883;
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(x), fy = f(y), fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function isChromaticColor(hex: string): boolean {
  const rgb = hexToRgb(hex);
  if (!rgb || Math.max(rgb[0], rgb[1], rgb[2]) - Math.min(rgb[0], rgb[1], rgb[2]) <= 15) return false;
  const [, a, b] = hexToLabSimple(hex);
  return Math.hypot(a, b) >= 20;
}

function colorsClose(hexA: string, hexB: string): boolean {
  if (hexA.toLowerCase() === hexB.toLowerCase()) return true;
  const [l1, a1, b1] = hexToLabSimple(hexA);
  const [l2, a2, b2] = hexToLabSimple(hexB);
  return Math.hypot(l1 - l2, a1 - a2, b1 - b2) <= 3.5;
}

function parseVarMap(vars: readonly string[] | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!Array.isArray(vars)) return map;
  for (const entry of vars) {
    if (typeof entry !== 'string') continue;
    const idx = entry.indexOf(':');
    if (idx <= 0) continue;
    const name = entry.slice(0, idx).trim();
    const val = entry.slice(idx + 1).trim();
    if (name.startsWith('--') && val) map.set(name.toLowerCase(), val);
  }
  return map;
}

function resolveVarHex(name: string, varMap: Map<string, string>): string | null {
  let cur = varMap.get(name);
  for (let hop = 0; hop < 4 && cur; hop++) {
    const direct = toSolidHex(cur);
    if (direct) return direct;
    const m = /^var\(\s*(--[a-z0-9_-]+)\s*(?:,\s*([^)]+))?\)$/i.exec(cur.trim());
    if (!m) return null;
    cur = varMap.get(m[1].toLowerCase()) ?? m[2]?.trim();
  }
  return null;
}

/** Validate and normalize an untrusted or serialized InkRoles object. */
export function sanitizeInkRoles(raw: unknown): InkRoles | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (!('body_ink' in rec) && !('muted_ink' in rec)) return null;
  const body_ink = toSolidHex(rec.body_ink);
  const muted_ink = toSolidHex(rec.muted_ink);
  if (!body_ink && !muted_ink) return null;
  return { body_ink, muted_ink: muted_ink && (!body_ink || !colorsClose(muted_ink, body_ink)) ? muted_ink : null };
}

/** Infer semantic primary body_ink vs muted_ink from CSS variables, body color, and weighted ink entries. */
export function inferInkRoles(input: InferInkRolesInput): InkRoles {
  const bg = toSolidHex(input.background);
  const bodyCol = toSolidHex(input.bodyColor);
  const varMap = parseVarMap(input.vars);

  const primaryVars: string[] = [];
  const mutedVars: Array<{ name: string; hex: string }> = [];
  for (const name of varMap.keys()) {
    const hex = resolveVarHex(name, varMap);
    if (!hex) continue;
    if (PRIMARY_INK_VAR_RE.test(name) && !EXCLUDED_VAR_PART_RE.test(name)) {
      primaryVars.push(hex);
    } else if (MUTED_INK_VAR_RE.test(name) && !NON_COLOR_VAR_RE.test(name)) {
      mutedVars.push({ name, hex });
    }
  }

  const inkEntries: Array<{ hex: string; weight: number }> = [];
  for (const e of input.ink ?? []) {
    const hex = toSolidHex(e?.value);
    if (!hex) continue;
    const w = typeof e?.weight === 'number' && Number.isFinite(e.weight) ? e.weight : 0;
    inkEntries.push({ hex, weight: w });
  }
  const fillHexes = new Set<string>();
  for (const e of input.fill ?? []) {
    const hex = toSolidHex(e?.value);
    if (hex) fillHexes.add(hex);
  }

  const readable = inkEntries.filter((e) => !bg || (!colorsClose(e.hex, bg) && contrastRatio(e.hex, bg) >= 2.5));
  const neutral = readable.filter((e) => !isChromaticColor(e.hex));
  const inReadable = (hex: string) => readable.some((e) => colorsClose(e.hex, hex));
  const isMutedVar = (hex: string) => mutedVars.some((m) => colorsClose(m.hex, hex));

  let bodyInk: string | null = null;
  const validPrimaryVars = primaryVars.filter((h) => !bg || (!colorsClose(h, bg) && contrastRatio(h, bg) >= 3.0));
  if (validPrimaryVars.length > 0) {
    bodyInk = validPrimaryVars.find((h) => inReadable(h) || (bodyCol !== null && colorsClose(h, bodyCol)))
      ?? (inkEntries.length === 0 || (bg !== null && contrastRatio(validPrimaryVars[0], bg) >= 4.5) ? validPrimaryVars[0] : null);
  }
  if (!bodyInk && bodyCol && (!bg || (!colorsClose(bodyCol, bg) && contrastRatio(bodyCol, bg) >= 4.5)) && !isMutedVar(bodyCol)) {
    bodyInk = bodyCol;
  }
  if (!bodyInk && neutral.length > 0) {
    if (bg) {
      const top = neutral[0];
      const topContrast = contrastRatio(top.hex, bg);
      const strongest = neutral.reduce((best, cur) => (contrastRatio(cur.hex, bg) > contrastRatio(best.hex, bg) ? cur : best), top);
      const strongContrast = contrastRatio(strongest.hex, bg);
      bodyInk = topContrast < 10.0 && strongContrast >= topContrast + 3.0 ? strongest.hex : top.hex;
    } else {
      bodyInk = neutral[0].hex;
    }
  }
  if (!bodyInk && readable.length > 0) bodyInk = readable[0].hex;

  let mutedInk: string | null = null;
  const bodyContrast = bg && bodyInk ? contrastRatio(bodyInk, bg) : null;
  for (const cand of mutedVars) {
    if (bg && (colorsClose(cand.hex, bg) || contrastRatio(cand.hex, bg) < 2.5)) continue;
    if (bodyInk && colorsClose(cand.hex, bodyInk)) continue;
    if (cand.name === '--muted' && fillHexes.has(cand.hex) && !inReadable(cand.hex)) continue;
    if (bodyContrast !== null && bg && contrastRatio(cand.hex, bg) >= bodyContrast) continue;
    mutedInk = cand.hex;
    break;
  }
  if (!mutedInk && bodyInk && neutral.length > 1) {
    const mutedCand = neutral.find((e) => {
      if (colorsClose(e.hex, bodyInk!)) return false;
      if (bg && bodyContrast !== null) return contrastRatio(e.hex, bg) <= bodyContrast - 1.5;
      return true;
    });
    if (mutedCand) mutedInk = mutedCand.hex;
  }

  return { body_ink: bodyInk, muted_ink: mutedInk };
}

/** Resolve semantic ink roles from a parsed SiteDigest (honoring explicit inkRoles or inferring for older digests). */
export function resolveDigestInkRoles(digest: {
  inkRoles?: unknown;
  page?: { background?: string | null };
  ink?: unknown;
  fill?: unknown;
  vars?: unknown;
}): InkRoles {
  return sanitizeInkRoles(digest.inkRoles) ?? inferInkRoles({
    background: digest.page?.background ?? null,
    ink: Array.isArray(digest.ink) ? digest.ink : [],
    fill: Array.isArray(digest.fill) ? digest.fill : [],
    vars: Array.isArray(digest.vars) ? digest.vars.filter((v): v is string => typeof v === 'string') : [],
  });
}

function stripHtmlCommentsAndScripts(html: string): string {
  const noComments = html.replace(/<!--[\s\S]*?-->/g, ' ');
  return noComments.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ');
}

function extractInlineStyleColor(styleAttr: string, tokens: Record<string, string>): string | null {
  let color: string | null = null;
  for (const m of styleAttr.matchAll(/(?:^|;)\s*color\s*:\s*([^;]+)/gi)) {
    const resolved = resolveVars(m[1].replace(/!important$/i, '').trim(), tokens);
    const hex = toSolidHex(resolved);
    if (hex) color = hex;
  }
  return color;
}

/** Resolve the effective default body text color declared in CSS (and optional inline body style). */
export function extractBodyInkColorFromCss(cssText: string, bodyInlineStyle?: string | null): string | null {
  const rules = parseCss(cssText, 'artifact.css');
  const tokens = buildTokens(rules);
  let rootCol: string | null = null;
  let bodyCol: string | null = null;

  for (const rule of rules) {
    if (rule.keyframes || (rule.media && !/^(?:screen|all)$/i.test(rule.media.trim()))) continue;
    const sels = rule.selector.split(',').map((s) => s.replace(/\s+/g, ' ').trim());
    const hitsBody = sels.some((s) => /^(?:html\s*>\s*)?body$/i.test(s));
    const hitsRoot = sels.some((s) => /^(?:html|:root)$/i.test(s));
    if (!hitsBody && !hitsRoot) continue;
    for (const d of rule.decls) {
      if (d.prop !== 'color') continue;
      const resolved = resolveVars(d.value.replace(/!important$/i, '').trim(), tokens);
      const hex = toSolidHex(resolved);
      if (!hex) continue;
      if (hitsBody) bodyCol = hex;
      if (hitsRoot) rootCol = hex;
    }
  }
  if (bodyInlineStyle) {
    const inlineHex = extractInlineStyleColor(bodyInlineStyle, tokens);
    if (inlineHex) bodyCol = inlineHex;
  }
  return bodyCol ?? rootCol ?? null;
}

/** Resolve the effective default body text color declared in an HTML document. */
export function extractBodyInkColorFromHtml(html: string): string | null {
  const clean = stripHtmlCommentsAndScripts(html);
  const styles: string[] = [];
  for (const m of clean.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) styles.push(m[1]);
  const bodyTag = /<body\b([^>]*)>/i.exec(clean);
  let inlineStyle: string | null = null;
  if (bodyTag) {
    const sm = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(bodyTag[1]);
    if (sm) inlineStyle = sm[1] ?? sm[2] ?? null;
  }
  return extractBodyInkColorFromCss(styles.join('\n'), inlineStyle);
}
