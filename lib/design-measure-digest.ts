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
  fill: WeightedEntry[];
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
  elements: RawElementRecord[];
  fontsLoaded: string[];
  fontFaces: string[];
  keyframes: { name: string; cssText: string }[];
  vars: string[];
  blindSpotRects: { left: number; top: number; right: number; bottom: number }[];
  media: { img: number; svg: number; video: number; canvas: number; iframe: number };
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
    if (cs.backgroundImage && cs.backgroundImage.includes('gradient')) addTally(grads, sanitizePageText(cs.backgroundImage, 160), 1);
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
    if (cs.filter && cs.filter !== 'none') addTally(filters, 'filter: ' + sanitizePageText(cs.filter, 100), 1);
    if (cs.backdropFilter && cs.backdropFilter !== 'none') addTally(filters, 'backdrop-filter: ' + sanitizePageText(cs.backdropFilter, 100), 1);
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
      if (keyframes.length < 20) keyframes.push(sanitizePageText(kf.cssText, 300));
    } else if (unusedSet.size < 30) {
      unusedSet.add(sanitizePageText(kf.name, 80));
    }
  }

  let covered = 0;
  for (const r of raw.blindSpotRects) {
    const w = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
    const h = Math.max(0, Math.min(r.bottom + scrollY, vh) - Math.max(r.top + scrollY, 0));
    covered += w * h;
  }
  const blindSpotPct = Math.min(100, Math.round((covered / (vw * vh)) * 100));

  return {
    title: sanitizePageText(raw.title, 160),
    url: sanitizePageText(raw.url, 300),
    viewport: vw,
    height: Math.round(raw.scrollHeight),
    themeColor: raw.themeColor ? sanitizePageText(raw.themeColor, 40) : null,
    colorScheme: sanitizePageText(raw.colorScheme || 'normal', 40),
    page: {
      background: normalizeCssColor(raw.bodyBackground) ?? normalizeCssColor(raw.htmlBackground),
      textChars,
    },
    fontsLoaded: [...new Set(raw.fontsLoaded.map((f) => sanitizePageText(f, 80)).filter(Boolean))].slice(0, 30),
    fontFaces: [...new Set(raw.fontFaces.map((f) => sanitizePageText(f, 120)).filter(Boolean))].slice(0, 30),
    fontFamilies: topTally(fontFamilies, 12),
    type: topTally(type, 18),
    ink: topTally(ink, 10),
    fill: topTally(fill, 12),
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
    vars: raw.vars.slice(0, 120).map((v) => sanitizePageText(v, 160)),
    blindSpotPct,
    blindSpotWarning: blindSpotPct >= BLIND_SPOT_THRESHOLD_PCT,
    media: raw.media,
    hovers: [],
  };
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
    section('Text colors (by characters)', d.ink, weighted),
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
