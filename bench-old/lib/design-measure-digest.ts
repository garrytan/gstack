/**
 * Pure deterministic site design-digest model, browser probe scripts, and
 * Markdown formatter for gstack-design-measure.
 *
 * Clean-room TypeScript port of ibelick/skills (skills/extract-taste/measure.mjs
 * at aa3806d9, MIT, Copyright (c) 2026 Julien Thibeaut; see NOTICE.md and
 * licenses/MIT-ibelick.txt). Adds gstack-specific headings and touch-target
 * extraction, untrusted-content sanitization, and container-scoped consent
 * banner handling so logged-in sessions never click arbitrary app buttons.
 */

import { inferInkRoles, sanitizeInkRoles, type InkRoles } from './design-measure-ink';

export type { InkRoles };
export const UNTRUSTED_BEGIN = '═══ BEGIN UNTRUSTED WEB CONTENT ═══';
export const UNTRUSTED_END = '═══ END UNTRUSTED WEB CONTENT ═══';
export const BLIND_SPOT_THRESHOLD_PCT = 15;

export interface WeightedEntry {
  value: string;
  weight: number;
  sample?: string;
}

export interface HeadingSample {
  tag: string;
  text: string;
  size: string;
  weight: string;
  lineHeight: string;
}

export interface TouchTargetSample {
  tag: string;
  text: string;
  width: number;
  height: number;
}

export interface HoverStyleSnapshot {
  color: string;
  backgroundColor: string;
  borderColor: string;
  boxShadow: string;
  transform: string;
  opacity: string;
  outlineColor: string;
  textDecoration: string;
}

export interface HoverStyleDiff {
  property: keyof HoverStyleSnapshot;
  rest: string;
  hover: string;
}

export interface HoverTargetMeta {
  index: number;
  tag: string;
  label: string;
  transition: string;
  rect: { x: number; y: number; w: number; h: number };
}

export interface HoverCapture {
  index: number;
  tag: string;
  label: string;
  transition: string;
  restPath: string | null;
  hoverPath: string | null;
  restStyles: HoverStyleSnapshot | null;
  hoverStyles: HoverStyleSnapshot | null;
  changes: HoverStyleDiff[];
}

export interface SiteDigest {
  title: string;
  url: string;
  viewport: number;
  height: number;
  themeColor: string | null;
  colorScheme: string;
  page: {
    background: string | null;
    textChars: number;
  };
  fontsLoaded: string[];
  fontFaces: string[];
  fontFamilies: WeightedEntry[];
  type: WeightedEntry[];
  ink: WeightedEntry[];
  inkRoles?: InkRoles;
  fill: WeightedEntry[];
  distinctNonGrayColors: number;
  headings: HeadingSample[];
  smallTouchTargets: TouchTargetSample[];
  lines: WeightedEntry[];
  radius: WeightedEntry[];
  shadow: WeightedEntry[];
  gradients: WeightedEntry[];
  filters: WeightedEntry[];
  spacing: WeightedEntry[];
  maxWidths: WeightedEntry[];
  transitions: WeightedEntry[];
  animations: WeightedEntry[];
  keyframes: string[];
  unusedKeyframes: string[];
  vars: string[];
  blindSpotPct: number;
  blindSpotWarning: boolean;
  media: {
    img: number;
    svg: number;
    video: number;
    canvas: number;
    iframe: number;
  };
  hovers: HoverCapture[];
}

export interface RawElementRecord {
  tag: string;
  visible: boolean;
  rect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
  ownText: string;
  textContent: string;
  interactive: boolean;
  style: {
    fontFamily: string;
    fontSize: string;
    lineHeight: string;
    fontWeight: string;
    letterSpacing: string;
    textTransform: string;
    fontStyle: string;
    color: string;
    backgroundColor: string;
    backgroundImage: string;
    borderTopWidth: string;
    borderTopStyle: string;
    borderTopColor: string;
    borderRightWidth: string;
    borderRightStyle: string;
    borderRightColor: string;
    borderBottomWidth: string;
    borderBottomStyle: string;
    borderBottomColor: string;
    borderLeftWidth: string;
    borderLeftStyle: string;
    borderLeftColor: string;
    borderTopLeftRadius: string;
    borderRadius: string;
    boxShadow: string;
    filter: string;
    backdropFilter: string;
    paddingTop: string;
    paddingBottom: string;
    paddingLeft: string;
    paddingRight: string;
    rowGap: string;
    columnGap: string;
    marginTop: string;
    marginBottom: string;
    maxWidth: string;
    transitionDuration: string;
    transitionProperty: string;
    transitionTimingFunction: string;
    animationName: string;
    animationDuration: string;
    animationTimingFunction: string;
    animationIterationCount: string;
  };
}

export interface RawPageData {
  title: string;
  url: string;
  viewport: number;
  viewportHeight: number;
  scrollHeight: number;
  scrollY?: number;
  themeColor: string | null;
  colorScheme: string;
  bodyBackground: string | null;
  htmlBackground: string | null;
  bodyColor?: string | null;
  elements: RawElementRecord[];
  fontsLoaded: string[];
  fontFaces: string[];
  keyframes: { name: string; cssText: string }[];
  vars: string[];
  blindSpotRects: { left: number; top: number; right: number; bottom: number }[];
  media: { img: number; svg: number; video: number; canvas: number; iframe: number };
}

/** Strip query strings, fragments, and userinfo before persisting a page URL in artifacts. */
export function redactUrlForArtifact(rawUrl: string | null | undefined): string {
  const cleaned = sanitizePageText(rawUrl, 600);
  if (!cleaned) return '';
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return sanitizePageText(parsed.origin + parsed.pathname, 300);
    }
    return sanitizePageText(parsed.protocol + '//' + parsed.hostname + parsed.pathname, 300);
  } catch {
    return sanitizePageText(cleaned.split(/[?#]/)[0], 300);
  }
}

/** Exact 2D union area of viewport-clipped rectangles as a percentage (0..100) of the first screen. */
export function computeUnionCoveragePct(
  rects: readonly { left: number; top: number; right: number; bottom: number }[],
  viewportWidth: number,
  viewportHeight: number,
  scrollY = 0,
): number {
  const vw = Math.max(1, viewportWidth);
  const vh = Math.max(1, viewportHeight);
  const clipped: [number, number, number, number][] = [];
  const xs = new Set<number>();
  for (const r of rects) {
    const x0 = Math.max(0, Math.min(vw, r.left));
    const x1 = Math.max(0, Math.min(vw, r.right));
    const y0 = Math.max(0, Math.min(vh, r.top + scrollY));
    const y1 = Math.max(0, Math.min(vh, r.bottom + scrollY));
    if (x1 > x0 && y1 > y0) {
      clipped.push([x0, y0, x1, y1]);
      xs.add(x0);
      xs.add(x1);
    }
  }
  if (clipped.length === 0) return 0;
  const sortedX = [...xs].sort((a, b) => a - b);
  let unionArea = 0;
  for (let i = 0; i < sortedX.length - 1; i++) {
    const x0 = sortedX[i];
    const x1 = sortedX[i + 1];
    if (x1 <= x0) continue;
    const ys: [number, number][] = [];
    for (const [rx0, ry0, rx1, ry1] of clipped) {
      if (rx0 <= x0 && rx1 >= x1) ys.push([ry0, ry1]);
    }
    if (ys.length === 0) continue;
    ys.sort((a, b) => a[0] - b[0]);
    let coveredY = 0;
    let curStart = ys[0][0];
    let curEnd = ys[0][1];
    for (let j = 1; j < ys.length; j++) {
      if (ys[j][0] <= curEnd) curEnd = Math.max(curEnd, ys[j][1]);
      else { coveredY += curEnd - curStart; curStart = ys[j][0]; curEnd = ys[j][1]; }
    }
    coveredY += curEnd - curStart;
    unionArea += (x1 - x0) * coveredY;
  }
  return Math.min(100, Math.round((unionArea / (vw * vh)) * 100));
}

/** Strip control chars, collapse whitespace, and neutralize fake untrusted-content fences. */
export function sanitizePageText(raw: string | null | undefined, maxLen = 200): string {
  if (!raw) return '';
  return String(raw)
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/═{2,}/g, '===')
    .replace(/(?:BEGIN|END)\s+UNTRUSTED\s+WEB\s+CONTENT/gi, '[redacted-marker]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/** Normalize rgb()/rgba()/hex colors to lowercase #rrggbb (with @pct% if translucent) or null if transparent. */
export function normalizeCssColor(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'transparent') return null;
  const rgbMatch = trimmed.match(/^rgba?\(([^)]+)\)$/i);
  if (rgbMatch) {
    const parts = rgbMatch[1].split(/[\s,/]+/).filter(Boolean);
    if (parts.length < 3) return null;
    const nums = parts.slice(0, 3).map((p) => (p.endsWith('%') ? (parseFloat(p) / 100) * 255 : parseFloat(p)));
    if (nums.some((n) => !Number.isFinite(n))) return null;
    let alpha = 1;
    if (parts.length >= 4) {
      const aStr = parts[3];
      alpha = aStr.endsWith('%') ? parseFloat(aStr) / 100 : parseFloat(aStr);
      if (!Number.isFinite(alpha)) alpha = 1;
    }
    if (alpha <= 0) return null;
    const hex = '#' + nums.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
    return alpha < 1 ? hex + ' @' + Math.round(alpha * 100) + '%' : hex;
  }
  const shortHex = trimmed.match(/^#([0-9a-f]{3})$/i);
  if (shortHex) {
    const [r, g, b] = shortHex[1].toLowerCase().split('');
    return '#' + r + r + g + g + b + b;
  }
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed.toLowerCase();
  return sanitizePageText(trimmed, 60);
}

function primaryFontFamily(fontFamily: string): string {
  const first = (fontFamily || '').split(',')[0] ?? '';
  return sanitizePageText(first.replace(/["']/g, ''), 60);
}

function addTally(map: Map<string, { n: number; sample?: string }>, key: string | null | undefined, weight = 1, sample?: string): void {
  if (!key || weight <= 0 || !Number.isFinite(weight)) return;
  const cur = map.get(key) ?? { n: 0, sample };
  cur.n += weight;
  if (!cur.sample && sample) cur.sample = sample;
  map.set(key, cur);
}

function topTally(map: Map<string, { n: number; sample?: string }>, limit: number): WeightedEntry[] {
  return [...map.entries()]
    .sort((a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([value, entry]) => (entry.sample ? { value, weight: Math.round(entry.n), sample: entry.sample } : { value, weight: Math.round(entry.n) }));
}

function splitFirstTiming(raw: string): string {
  return (raw || '').split(/,(?![^(]*\))/)[0]?.trim() ?? '';
}

/** Count distinct non-gray #rrggbb colors across color keys (ignores alpha suffix; chroma > 12). */
export function countDistinctNonGrayColors(keys: Iterable<string>): number {
  const nonGray = new Set<string>();
  for (const raw of keys) {
    const m = /^#([0-9a-f]{6})/i.exec(raw.trim());
    if (!m) continue;
    const hex = m[1].toLowerCase();
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    if (Math.max(r, g, b) - Math.min(r, g, b) > 12) nonGray.add('#' + hex);
  }
  return nonGray.size;
}

/** Strip credentials, query/fragment secrets, and data URIs from CSS url(...) tokens (including truncated unclosed url(...). */
export function redactCssUrls(raw: string, maxLen: number): string {
  const redactToken = (u: string): string => {
    const trimmed = u.trim();
    if (/^data:/i.test(trimmed)) return 'data-uri';
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return redactUrlForArtifact(trimmed);
    return trimmed.split(/[?#]/)[0];
  };
  const scrubbed = raw
    .replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (_m, _q, u: string) => 'url(' + redactToken(u) + ')')
    .replace(/url\(\s*(['"]?)([^)'"]+)$/gi, (_m, _q, u: string) => 'url(' + redactToken(u) + ')');
  return sanitizePageText(scrubbed, maxLen);
}

/** Strip query/fragment parameters from @font-face file tokens before persisting. */
export function redactFontFace(raw: string): string {
  const scrubbed = raw.replace(/\S+[?#]\S*/g, (tok) => tok.split(/[?#]/)[0]);
  return redactCssUrls(scrubbed, 120);
}

/** Compute a complete deterministic SiteDigest from raw DOM & CSS measurements. */
export function buildSiteDigest(raw: RawPageData): SiteDigest {
  const vw = Math.max(1, raw.viewport);
  const vh = Math.max(1, raw.viewportHeight);
  const scrollY = raw.scrollY ?? 0;

  const fontFamilies = new Map<string, { n: number; sample?: string }>();
  const type = new Map<string, { n: number; sample?: string }>();
  const ink = new Map<string, { n: number; sample?: string }>();
  const fill = new Map<string, { n: number; sample?: string }>();
  const line = new Map<string, { n: number; sample?: string }>();
  const radius = new Map<string, { n: number; sample?: string }>();
  const shadow = new Map<string, { n: number; sample?: string }>();
  const space = new Map<string, { n: number; sample?: string }>();
  const widths = new Map<string, { n: number; sample?: string }>();
  const trans = new Map<string, { n: number; sample?: string }>();
  const anim = new Map<string, { n: number; sample?: string }>();
  const grads = new Map<string, { n: number; sample?: string }>();
  const filters = new Map<string, { n: number; sample?: string }>();
  const headings: HeadingSample[] = [];
  const smallTouchTargets: TouchTargetSample[] = [];
  const usedAnims = new Set<string>();
  let textChars = 0;

  for (const el of raw.elements) {
    for (const n of (el.style.animationName || '').split(',')) {
      const name = n.trim();
      if (name && name !== 'none') usedAnims.add(name);
    }
    if (!el.visible || el.rect.width < 1 || el.rect.height < 1) continue;
    const cs = el.style;
    const tag = el.tag.toLowerCase();
    const own = sanitizePageText(el.ownText, 4000);
    if (own) {
      textChars += own.length;
      const fam = primaryFontFamily(cs.fontFamily);
      const fsPx = parseFloat(cs.fontSize) || 16;
      const ls = cs.letterSpacing === 'normal' || !cs.letterSpacing ? '0' : (parseFloat(cs.letterSpacing) / fsPx).toFixed(3) + 'em';
      const lh = cs.lineHeight === 'normal' || !cs.lineHeight ? 'normal' : (parseFloat(cs.lineHeight) / fsPx).toFixed(2);
      const tt = cs.textTransform && cs.textTransform !== 'none' ? ' ' + cs.textTransform : '';
      const it = cs.fontStyle && cs.fontStyle !== 'normal' ? ' ' + cs.fontStyle : '';
      addTally(fontFamilies, fam, own.length, own.slice(0, 48));
      addTally(type, fam + ' · ' + fsPx + 'px/' + lh + ' · ' + cs.fontWeight + ' · ls ' + ls + tt + it + ' · ' + tag, own.length, own.slice(0, 48));
      addTally(ink, normalizeCssColor(cs.color), own.length);
    }
    if (/^h[1-6]$/.test(tag) && headings.length < 60) {
      const hText = sanitizePageText(el.textContent, 60);
      if (hText) headings.push({ tag: tag.toUpperCase(), text: hText, size: cs.fontSize, weight: cs.fontWeight, lineHeight: cs.lineHeight });
    }
    if (el.interactive && smallTouchTargets.length < 20 && (el.rect.width < 44 || el.rect.height < 44)) {
      smallTouchTargets.push({ tag: tag.toUpperCase(), text: sanitizePageText(el.textContent, 30), width: Math.round(el.rect.width), height: Math.round(el.rect.height) });
    }
    const area = (Math.min(el.rect.width, vw) * Math.min(el.rect.height, 4000)) / 1000;
    addTally(fill, normalizeCssColor(cs.backgroundColor), area);
    if (cs.backgroundImage && cs.backgroundImage.includes('gradient')) addTally(grads, redactCssUrls(cs.backgroundImage, 160), 1);
    const borders: [string, string, string][] = [
      [cs.borderTopWidth, cs.borderTopStyle, cs.borderTopColor],
      [cs.borderRightWidth, cs.borderRightStyle, cs.borderRightColor],
      [cs.borderBottomWidth, cs.borderBottomStyle, cs.borderBottomColor],
      [cs.borderLeftWidth, cs.borderLeftStyle, cs.borderLeftColor],
    ];
    for (const [bw, bs, bc] of borders) {
      const bColor = normalizeCssColor(bc);
      if (parseFloat(bw) > 0 && bs !== 'none' && bColor) addTally(line, parseFloat(bw) + 'px ' + bColor, 1);
    }
    if (cs.borderTopLeftRadius && cs.borderTopLeftRadius !== '0px') addTally(radius, sanitizePageText(cs.borderRadius, 60), 1, tag);
    if (cs.boxShadow && cs.boxShadow !== 'none') addTally(shadow, sanitizePageText(cs.boxShadow, 120), 1, tag);
    if (cs.filter && cs.filter !== 'none') addTally(filters, 'filter: ' + redactCssUrls(cs.filter, 100), 1);
    if (cs.backdropFilter && cs.backdropFilter !== 'none') addTally(filters, 'backdrop-filter: ' + redactCssUrls(cs.backdropFilter, 100), 1);
    for (const val of [cs.paddingTop, cs.paddingBottom, cs.paddingLeft, cs.paddingRight, cs.rowGap, cs.columnGap, cs.marginTop, cs.marginBottom]) {
      const n = parseFloat(val);
      if (Number.isFinite(n) && n > 0) addTally(space, n + 'px', 1);
    }
    if (cs.maxWidth && cs.maxWidth !== 'none' && el.rect.width > 240) addTally(widths, sanitizePageText(cs.maxWidth, 40), 1);
    if (cs.transitionDuration && cs.transitionDuration.split(',').some((d) => parseFloat(d) > 0)) {
      addTally(trans, sanitizePageText(cs.transitionProperty, 60) + ' ' + cs.transitionDuration.split(',')[0].trim() + ' ' + splitFirstTiming(cs.transitionTimingFunction), 1);
    }
    if (cs.animationName && cs.animationName !== 'none') {
      addTally(anim, sanitizePageText(cs.animationName, 60) + ' ' + cs.animationDuration + ' ' + cs.animationTimingFunction + ' ' + cs.animationIterationCount, 1);
    }
  }

  const keyframes: string[] = [];
  const unusedSet = new Set<string>();
  for (const kf of raw.keyframes) {
    if (usedAnims.has(kf.name)) {
      if (keyframes.length < 20) keyframes.push(redactCssUrls(kf.cssText, 300));
    } else if (unusedSet.size < 30) {
      unusedSet.add(sanitizePageText(kf.name, 80));
    }
  }

  const blindSpotPct = computeUnionCoveragePct(raw.blindSpotRects, vw, vh, scrollY);
  const pageBg = normalizeCssColor(raw.bodyBackground) ?? normalizeCssColor(raw.htmlBackground);
  const topInk = topTally(ink, 10);
  const topFill = topTally(fill, 12);
  const cleanVars = raw.vars.slice(0, 120).map((v) => redactCssUrls(v, 160));
  const inkRoles = inferInkRoles({
    background: pageBg,
    bodyColor: normalizeCssColor(raw.bodyColor),
    ink: topInk,
    fill: topFill,
    vars: cleanVars,
  });

  return {
    title: sanitizePageText(raw.title, 160),
    url: redactUrlForArtifact(raw.url),
    viewport: vw,
    height: Math.round(raw.scrollHeight),
    themeColor: raw.themeColor ? sanitizePageText(raw.themeColor, 40) : null,
    colorScheme: sanitizePageText(raw.colorScheme || 'normal', 40),
    page: {
      background: pageBg,
      textChars,
    },
    fontsLoaded: [...new Set(raw.fontsLoaded.map((f) => sanitizePageText(f, 80)).filter(Boolean))].slice(0, 30),
    fontFaces: [...new Set(raw.fontFaces.map((f) => redactFontFace(f)).filter(Boolean))].slice(0, 30),
    fontFamilies: topTally(fontFamilies, 12),
    type: topTally(type, 18),
    ink: topInk,
    inkRoles,
    fill: topFill,
    distinctNonGrayColors: countDistinctNonGrayColors([...ink.keys(), ...fill.keys()]),
    headings,
    smallTouchTargets,
    lines: topTally(line, 8),
    radius: topTally(radius, 10),
    shadow: topTally(shadow, 8),
    gradients: topTally(grads, 6),
    filters: topTally(filters, 6),
    spacing: topTally(space, 16),
    maxWidths: topTally(widths, 6),
    transitions: topTally(trans, 10),
    animations: topTally(anim, 8),
    keyframes,
    unusedKeyframes: [...unusedSet],
    vars: cleanVars,
    blindSpotPct,
    blindSpotWarning: blindSpotPct >= BLIND_SPOT_THRESHOLD_PCT,
    media: raw.media,
    hovers: [],
  };
}

function clampNum(raw: unknown, min: number, max: number, fallback = 0): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function sanitizeWeightedList(raw: unknown, maxItems: number, valueLen = 160, sampleLen = 60): WeightedEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: WeightedEntry[] = [];
  for (const item of raw) {
    if (out.length >= maxItems || !item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const value = sanitizePageText(typeof rec.value === 'string' ? rec.value : String(rec.value ?? ''), valueLen);
    if (!value) continue;
    const weight = clampNum(rec.weight, 0, 1_000_000_000, 0);
    const sample = typeof rec.sample === 'string' ? sanitizePageText(rec.sample, sampleLen) : '';
    out.push(sample ? { value, weight, sample } : { value, weight });
  }
  return out;
}

function sanitizeStringList(raw: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (out.length >= maxItems) break;
    if (typeof item !== 'string') continue;
    const s = sanitizePageText(item, maxLen);
    if (s) out.push(s);
  }
  return out;
}

/** Host-side schema validator and sanitizer for untrusted browser digest JSON. */
export function sanitizeSiteDigest(raw: unknown): SiteDigest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Browser digest returned a non-object value.');
  }
  const r = raw as Record<string, unknown>;
  const pageRec = r.page && typeof r.page === 'object' && !Array.isArray(r.page) ? (r.page as Record<string, unknown>) : {};
  const mediaRec = r.media && typeof r.media === 'object' && !Array.isArray(r.media) ? (r.media as Record<string, unknown>) : {};
  const headings: HeadingSample[] = [];
  if (Array.isArray(r.headings)) {
    for (const h of r.headings) {
      if (headings.length >= 60 || !h || typeof h !== 'object') continue;
      const hr = h as Record<string, unknown>;
      const tag = sanitizePageText(typeof hr.tag === 'string' ? hr.tag : '', 8).toUpperCase();
      const text = sanitizePageText(typeof hr.text === 'string' ? hr.text : '', 60);
      if (!/^H[1-6]$/.test(tag) || !text) continue;
      headings.push({
        tag,
        text,
        size: sanitizePageText(typeof hr.size === 'string' ? hr.size : '', 24),
        weight: sanitizePageText(typeof hr.weight === 'string' ? hr.weight : '', 16),
        lineHeight: sanitizePageText(typeof hr.lineHeight === 'string' ? hr.lineHeight : '', 24),
      });
    }
  }
  const smallTouchTargets: TouchTargetSample[] = [];
  if (Array.isArray(r.smallTouchTargets)) {
    for (const t of r.smallTouchTargets) {
      if (smallTouchTargets.length >= 20 || !t || typeof t !== 'object') continue;
      const tr = t as Record<string, unknown>;
      smallTouchTargets.push({
        tag: sanitizePageText(typeof tr.tag === 'string' ? tr.tag : '', 16).toUpperCase(),
        text: sanitizePageText(typeof tr.text === 'string' ? tr.text : '', 30),
        width: clampNum(tr.width, 0, 10000, 0),
        height: clampNum(tr.height, 0, 10000, 0),
      });
    }
  }
  const blindSpotPct = clampNum(r.blindSpotPct, 0, 100, 0);
  const bgRaw = typeof pageRec.background === 'string' ? sanitizePageText(pageRec.background, 40) : '';
  const bodyColorRaw = typeof r.bodyColor === 'string' ? sanitizePageText(r.bodyColor, 40) : null;
  const inkList = sanitizeWeightedList(r.ink, 10, 40, 20);
  const fillList = sanitizeWeightedList(r.fill, 12, 40, 20);
  const cleanVars = sanitizeStringList(r.vars, 120, 160).map((v) => redactCssUrls(v, 160)).filter(Boolean);
  const inkRoles = sanitizeInkRoles(r.inkRoles) ?? inferInkRoles({
    background: bgRaw || null,
    bodyColor: bodyColorRaw,
    ink: inkList,
    fill: fillList,
    vars: cleanVars,
  });
  return {
    title: sanitizePageText(typeof r.title === 'string' ? r.title : '', 160),
    url: redactUrlForArtifact(typeof r.url === 'string' ? r.url : ''),
    viewport: clampNum(r.viewport, 1, 16384, 1440),
    height: clampNum(r.height, 0, 1_000_000, 0),
    themeColor: typeof r.themeColor === 'string' && r.themeColor.trim() ? sanitizePageText(r.themeColor, 40) : null,
    colorScheme: sanitizePageText(typeof r.colorScheme === 'string' ? r.colorScheme : 'normal', 40) || 'normal',
    page: {
      background: bgRaw || null,
      textChars: clampNum(pageRec.textChars, 0, 100_000_000, 0),
    },
    fontsLoaded: sanitizeStringList(r.fontsLoaded, 30, 80),
    fontFaces: sanitizeStringList(r.fontFaces, 30, 120).map((f) => redactFontFace(f)).filter(Boolean),
    fontFamilies: sanitizeWeightedList(r.fontFamilies, 12, 60, 48),
    type: sanitizeWeightedList(r.type, 18, 160, 48),
    ink: inkList,
    inkRoles,
    fill: fillList,
    distinctNonGrayColors: clampNum(
      r.distinctNonGrayColors,
      0,
      100_000,
      countDistinctNonGrayColors([
        ...inkList.map((e) => e.value),
        ...fillList.map((e) => e.value),
      ]),
    ),
    headings,
    smallTouchTargets,
    lines: sanitizeWeightedList(r.lines, 8, 60, 24),
    radius: sanitizeWeightedList(r.radius, 10, 60, 24),
    shadow: sanitizeWeightedList(r.shadow, 8, 120, 24),
    gradients: sanitizeWeightedList(r.gradients, 6, 160, 24).map((g) => ({ ...g, value: redactCssUrls(g.value, 160) })),
    filters: sanitizeWeightedList(r.filters, 6, 120, 24).map((f) => ({ ...f, value: redactCssUrls(f.value, 120) })),
    spacing: sanitizeWeightedList(r.spacing, 16, 30, 24),
    maxWidths: sanitizeWeightedList(r.maxWidths, 6, 40, 24),
    transitions: sanitizeWeightedList(r.transitions, 10, 120, 24),
    animations: sanitizeWeightedList(r.animations, 8, 120, 24),
    keyframes: sanitizeStringList(r.keyframes, 20, 300).map((k) => redactCssUrls(k, 300)).filter(Boolean),
    unusedKeyframes: sanitizeStringList(r.unusedKeyframes, 30, 80),
    vars: cleanVars,
    blindSpotPct,
    blindSpotWarning: blindSpotPct >= BLIND_SPOT_THRESHOLD_PCT,
    media: {
      img: clampNum(mediaRec.img, 0, 100_000, 0),
      svg: clampNum(mediaRec.svg, 0, 100_000, 0),
      video: clampNum(mediaRec.video, 0, 100_000, 0),
      canvas: clampNum(mediaRec.canvas, 0, 100_000, 0),
      iframe: clampNum(mediaRec.iframe, 0, 100_000, 0),
    },
    hovers: [],
  };
}

/** Host-side sanitizer for untrusted hover style snapshots from page eval. */
export function sanitizeHoverStyles(raw: unknown): HoverStyleSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const str = (k: string, fallback = '') => sanitizePageText(typeof r[k] === 'string' ? (r[k] as string) : fallback, 120);
  return {
    color: str('color'),
    backgroundColor: str('backgroundColor'),
    borderColor: str('borderColor'),
    boxShadow: str('boxShadow', 'none'),
    transform: str('transform', 'none'),
    opacity: str('opacity', '1'),
    outlineColor: str('outlineColor'),
    textDecoration: str('textDecoration', 'none'),
  };
}

/** Host-side validator for page-returned hover target metadata: blocks path traversal & caps to 4 targets. */
export function sanitizeHoverTargets(raw: unknown): HoverTargetMeta[] {
  if (!Array.isArray(raw)) return [];
  const out: HoverTargetMeta[] = [];
  const seenIdx = new Set<number>();
  for (const item of raw) {
    if (out.length >= 4 || !item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const idx = rec.index;
    if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 1 || idx > 4 || seenIdx.has(idx)) continue;
    const rectObj = rec.rect;
    if (!rectObj || typeof rectObj !== 'object' || Array.isArray(rectObj)) continue;
    const rr = rectObj as Record<string, unknown>;
    const x = Number(rr.x), y = Number(rr.y), w = Number(rr.w), h = Number(rr.h);
    if (![x, y, w, h].every(Number.isFinite) || x < 0 || y < 0 || w <= 0 || h <= 0 || w > 16384 || h > 16384) continue;
    seenIdx.add(idx);
    out.push({
      index: idx,
      tag: sanitizePageText(typeof rec.tag === 'string' ? rec.tag : '', 24),
      label: sanitizePageText(typeof rec.label === 'string' ? rec.label : '', 40),
      transition: sanitizePageText(typeof rec.transition === 'string' ? rec.transition : '', 100),
      rect: { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) },
    });
  }
  return out;
}

/** Diff two HoverStyleSnapshot captures into changed CSS properties. */
export function diffHoverStyles(rest: HoverStyleSnapshot | null, hover: HoverStyleSnapshot | null): HoverStyleDiff[] {
  if (!rest || !hover) return [];
  const keys: (keyof HoverStyleSnapshot)[] = [
    'color', 'backgroundColor', 'borderColor', 'boxShadow',
    'transform', 'opacity', 'outlineColor', 'textDecoration',
  ];
  const diffs: HoverStyleDiff[] = [];
  for (const property of keys) {
    const r = sanitizePageText(rest[property], 120);
    const h = sanitizePageText(hover[property], 120);
    if (r !== h) diffs.push({ property, rest: r, hover: h });
  }
  return diffs;
}

/** Format a SiteDigest into concise, scannable Markdown. */
export function formatDigestMarkdown(d: SiteDigest): string {
  const section = <T>(title: string, rows: readonly T[], fmt: (row: T) => string): string =>
    rows.length ? '\n## ' + title + '\n' + rows.map((r) => '- ' + fmt(r)).join('\n') + '\n' : '';
  const weighted = (r: WeightedEntry) => r.value + '  x' + r.weight;
  const parts: string[] = [
    '# ' + (d.title || '(untitled)') + '\n' + d.url + '\nviewport ' + d.viewport + 'px · page ' + d.height + 'px tall · background ' + (d.page.background ?? 'transparent') + ' · color-scheme ' + d.colorScheme + (d.themeColor ? ' · theme-color ' + d.themeColor : ''),
    'media: ' + d.media.img + ' img, ' + d.media.svg + ' svg, ' + d.media.video + ' video, ' + d.media.canvas + ' canvas, ' + d.media.iframe + ' iframe' +
      (d.blindSpotWarning
        ? '\nWARNING: ' + d.blindSpotPct + '% of the first screen is canvas, video, or iframe — this digest cannot inspect inside it. Measure those regions from screenshots with crop and pick.'
        : ''),
    section('Fonts loaded', d.fontsLoaded, (v) => v),
    section('@font-face files', d.fontFaces, (v) => v),
    section('Font families (by characters)', d.fontFamilies, (r) => r.value + '  x' + r.weight + (r.sample ? '  "' + r.sample + '"' : '')),
    section('Type scale (family · size/line-height · weight · tracking · tag, by characters)', d.type, (r) => r.value + '  x' + r.weight + (r.sample ? '  "' + r.sample + '"' : '')),
    'distinct non-gray colors: ' + d.distinctNonGrayColors + (d.distinctNonGrayColors > 12 ? ' (>12 non-gray colors)' : ''),
    (() => {
      const roles = d.inkRoles ?? inferInkRoles({ background: d.page.background, ink: d.ink, fill: d.fill, vars: d.vars });
      const fmtInk = (r: WeightedEntry) => {
        const hex = r.value.toLowerCase();
        const tag = roles.body_ink && hex === roles.body_ink ? '  [body_ink]'
          : roles.muted_ink && hex === roles.muted_ink ? '  [muted_ink]'
          : '';
        return r.value + '  x' + r.weight + tag;
      };
      const block = section('Text colors (by characters)', d.ink, fmtInk);
      const roleParts = [
        roles.body_ink ? 'body_ink=' + roles.body_ink : '',
        roles.muted_ink ? 'muted_ink=' + roles.muted_ink : '',
      ].filter(Boolean);
      const summary = roleParts.length ? 'semantic ink roles: ' + roleParts.join(', ') + ' (bind body text to body_ink, not muted_ink)\n' : '';
      return block + summary;
    })(),
    section('Background fills (by area)', d.fill, weighted),
    section('Headings (h1-h6)', d.headings, (h) => h.tag + ' ' + h.size + '/' + h.lineHeight + ' w' + h.weight + ' "' + h.text + '"'),
    section('Small touch targets (<44px)', d.smallTouchTargets, (t) => t.tag + ' ' + t.width + 'x' + t.height + 'px "' + t.text + '"'),
    section('Borders', d.lines, weighted),
    section('Radii', d.radius, (r) => r.value + '  x' + r.weight + (r.sample ? '  (' + r.sample + ')' : '')),
    section('Shadows', d.shadow, (r) => r.value + '  x' + r.weight + (r.sample ? '  (' + r.sample + ')' : '')),
    section('Gradients', d.gradients, weighted),
    section('Filters', d.filters, weighted),
    section('Spacing values', d.spacing, weighted),
    section('Max widths', d.maxWidths, weighted),
    section('Transitions', d.transitions, weighted),
    section('Animations', d.animations, weighted),
    section('Keyframes used on this page', d.keyframes, (v) => v),
    d.unusedKeyframes.length
      ? '\n## Unused keyframes in CSS\nNot evidence of motion on this page; build motion only from used keyframes or observed screenshots.\n' + d.unusedKeyframes.join(', ') + '\n'
      : '',
    section('Root CSS variables', d.vars, (v) => v),
    section('Hover states (rest vs hover)', d.hovers, (h) => {
      const diffText = h.changes.length
        ? h.changes.map((c) => c.property + ': ' + c.rest + ' -> ' + c.hover).join('; ')
        : 'no computed style delta';
      return '"' + h.label + '" (' + h.tag + ') · ' + h.transition + ' · ' + diffText;
    }),
  ];
  return parts.filter(Boolean).join('\n').trimEnd() + '\n';
}
