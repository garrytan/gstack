/**
 * Deterministic fidelity and specimen-hygiene checker for gstack-design-measure.
 *
 * Compares a generated HTML/CSS specimen canvas or DESIGN.md against a captured
 * reference digest.json (from `site`) or palette.json (from `image`). Checks
 * primary/accent palette fidelity via CIEDE2000 Delta-E or exact hex matching,
 * font family coverage, spacing and border-radius token coverage, and optional
 * specimen HTML hygiene. Strictly zero third-party npm dependencies (--no-install
 * safe).
 *
 * Clean-room TypeScript implementation inspired by ibelick/skills
 * (skills/extract-taste/measure.mjs at aa3806d9, MIT, Copyright (c) 2026 Julien
 * Thibeaut; see NOTICE.md and licenses/MIT-ibelick.txt).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseColor } from './design-lint/color';
import { parseDesignMd, tokensFlat } from './design-md';
import { redactUrlForArtifact, sanitizePageText, type InkRoles, type SiteDigest, type WeightedEntry } from './design-measure-digest';
import { extractBodyInkColorFromCss, extractBodyInkColorFromHtml, resolveDigestInkRoles } from './design-measure-ink';

export const MAX_CHECK_FILE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_DELTA_E = 3.0;
export const DEFAULT_MIN_FONT_COVERAGE = 1.0;
export const DEFAULT_MIN_SPACING_COVERAGE = 0.5;
export const DEFAULT_MIN_RADIUS_COVERAGE = 0.5;

const GENERIC_FONTS = new Set([
  'sans-serif', 'serif', 'monospace', 'cursive', 'fantasy', 'math', 'emoji', 'fangsong',
  'system-ui', '-apple-system', 'blinkmacsystemfont', 'segoe ui', 'ui-sans-serif',
  'ui-serif', 'ui-monospace', 'ui-rounded', 'inherit', 'initial', 'unset',
]);
const NON_FAMILY_VAR_RE = /(?:size|weight|line|height|leading|tracking|spacing|scale|ratio|style|stretch)/i;
const NUMERIC_CSS_RE = /^-?\d+(?:\.\d+)?(?:px|rem|em|%|vw|vh|ch)?$/i;
const SPACE_PROP_RE = /^(?:(?:padding|margin)(?:-(?:top|right|bottom|left|inline|block|inline-start|inline-end|block-start|block-end))?|(?:row-|column-)?gap)$/;
const RADIUS_PROP_RE = /^border(?:-(?:top|bottom)-(?:left|right))?-radius$/;
const COLOR_PROP_RE = /^(?:color|background(?:-color|-image)?|border(?:-(?:top|right|bottom|left))?(?:-color)?|outline(?:-color)?|fill|stroke|accent-color|caret-color|text-decoration-color)$/;

export type ColorRole = 'background' | 'ink' | 'surface' | 'accent';
export type ArtifactKind = 'html' | 'css' | 'design-md';
export type ReferenceKind = 'site' | 'image' | 'none';
export type CheckStatus = 'pass' | 'fail' | 'skipped';

export interface PaletteTarget { role: ColorRole; hex: string; weight?: number }
export interface PaletteMatchItem {
  role: ColorRole; expected: string; matched: string | null;
  deltaE: number | null; exact: boolean; passed: boolean;
}
export interface ReferenceTargets {
  kind: 'site' | 'image'; palette: PaletteTarget[]; fonts: string[];
  spacingPx: number[]; radiusTokens: (number | 'pill')[]; inkRoles?: InkRoles;
}
export interface SpecimenHygiene {
  status: 'pass' | 'warn' | 'fail' | 'skipped';
  externalCdnScripts: string[]; placeholders: string[];
  hasReducedMotion: boolean | null; hasFocusVisible: boolean | null;
  canvasPieces: number; issues: string[];
}
export interface ExtractedArtifactTokens {
  kind: ArtifactKind; colors: string[]; fonts: string[];
  spacingPx: number[]; radiusTokens: (number | 'pill')[]; hygiene: SpecimenHygiene; bodyColor?: string | null;
}
export interface CheckOptions {
  digestPath?: string; maxDeltaE?: number; exactHex?: boolean;
  minFontCoverage?: number; minSpacingCoverage?: number;
  minRadiusCoverage?: number; strictSpecimen?: boolean;
}
export interface CoverageSummary {
  status: CheckStatus; expected: string[]; matched: string[]; missing: string[]; coverage: number;
}
export interface PaletteSummary {
  status: CheckStatus; maxObservedDeltaE: number | null; exactMatches: number;
  matchedCount: number; totalCount: number; items: PaletteMatchItem[];
}
export interface DesignMeasureCheckResult {
  ok: boolean; artifactPath: string; artifactKind: ArtifactKind;
  digestPath: string | null; referenceKind: ReferenceKind;
  thresholds: {
    maxDeltaE: number; exactHex: boolean; minFontCoverage: number;
    minSpacingCoverage: number; minRadiusCoverage: number;
  };
  palette: PaletteSummary; fonts: CoverageSummary; spacing: CoverageSummary;
  radius: CoverageSummary; hygiene: SpecimenHygiene;
  failures: string[]; warnings: string[];
}

interface LabColor { L: number; a: number; b: number }
interface Rgb255 { r: number; g: number; b: number }

const EMPTY_HYGIENE: SpecimenHygiene = {
  status: 'skipped', externalCdnScripts: [], placeholders: [],
  hasReducedMotion: null, hasFocusVisible: null, canvasPieces: 0, issues: [],
};

function readRegularFileNoFollow(rawPath: string, label: string): { resolved: string; content: string } {
  if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0')) throw new Error(`Invalid ${label} path.`);
  const resolved = path.resolve(rawPath);
  let fd: number;
  try {
    if (fs.lstatSync(resolved).isSymbolicLink()) throw new Error(`Refusing symlink ${label}: ${resolved}`);
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') throw new Error(`${label} not found: ${resolved}`);
    if (code === 'ELOOP') throw new Error(`Refusing symlink ${label}: ${resolved}`);
    throw err;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${label} is not a regular file: ${resolved}`);
    if (stat.size > MAX_CHECK_FILE_BYTES) throw new Error(`${label} exceeds ${MAX_CHECK_FILE_BYTES} bytes: ${resolved}`);
    return { resolved, content: fs.readFileSync(fd, 'utf8') };
  } finally { fs.closeSync(fd); }
}

const clampByte = (n: number): number => Math.max(0, Math.min(255, Math.round(n)));

/** Normalize an effectively opaque CSS color literal to #rrggbb; translucent values return null. */
export function normalizeHexColor(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const parsed = parseColor(raw);
  if (!parsed || parsed.alpha < 0.99) return null;
  const rgb = [clampByte(parsed.r * 255), clampByte(parsed.g * 255), clampByte(parsed.b * 255)];
  return '#' + rgb.map((c) => c.toString(16).padStart(2, '0')).join('');
}

function hexToRgb255(hex: string): Rgb255 | null {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function isChromaticHex(hex: string): boolean {
  const rgb = hexToRgb255(hex);
  if (!rgb || Math.max(rgb.r, rgb.g, rgb.b) - Math.min(rgb.r, rgb.g, rgb.b) <= 15) return false;
  const lab = hexToLab(hex);
  return Math.hypot(lab.a, lab.b) >= 20;
}

/** Convert sRGB hex (#rrggbb) to CIE L*a*b* (D65 illuminant). */
export function hexToLab(hex: string): LabColor {
  const rgb = hexToRgb255(hex);
  if (!rgb) throw new Error(`Invalid normalized hex color: ${hex}`);
  const lin = (v: number) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const r = lin(rgb.r), g = lin(rgb.g), b = lin(rgb.b);
  const x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047;
  const y = 0.2126729 * r + 0.7151522 * g + 0.0721750 * b;
  const z = (0.0193339 * r + 0.1191920 * g + 0.9503041 * b) / 1.08883;
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(x), fy = f(y), fz = f(z);
  return { L: 116 * fy - 16, a: 500 * (fx - fy), b: 200 * (fy - fz) };
}

/** Perceptual color distance using CIEDE2000 (Delta-E 2000). */
export function deltaE2000(hex1: string, hex2: string): number {
  const aHex = hex1.toLowerCase(), bHex = hex2.toLowerCase();
  if (aHex === bHex) return 0;
  const c1 = hexToLab(aHex), c2 = hexToLab(bHex);
  const rad = (deg: number) => (deg * Math.PI) / 180;
  const deg = (r: number) => (r * 180) / Math.PI;
  const Cbar = (Math.hypot(c1.a, c1.b) + Math.hypot(c2.a, c2.b)) / 2;
  const G = 0.5 * (1 - Math.sqrt((Cbar ** 7) / (Cbar ** 7 + 25 ** 7)));
  const a1p = (1 + G) * c1.a, a2p = (1 + G) * c2.a;
  const C1p = Math.hypot(a1p, c1.b), C2p = Math.hypot(a2p, c2.b);
  const h1p = C1p === 0 ? 0 : (deg(Math.atan2(c1.b, a1p)) + 360) % 360;
  const h2p = C2p === 0 ? 0 : (deg(Math.atan2(c2.b, a2p)) + 360) % 360;
  const dLp = c2.L - c1.L, dCp = C2p - C1p;
  let dhp = 0;
  if (C1p * C2p !== 0) {
    const diff = h2p - h1p;
    dhp = Math.abs(diff) <= 180 ? diff : diff > 180 ? diff - 360 : diff + 360;
  }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin(rad(dhp / 2));
  const Lbarp = (c1.L + c2.L) / 2, Cbarp = (C1p + C2p) / 2;
  let Hbarp = h1p + h2p;
  if (C1p * C2p !== 0) {
    Hbarp = Math.abs(h1p - h2p) <= 180 ? Hbarp / 2 : (Hbarp < 360 ? Hbarp + 360 : Hbarp - 360) / 2;
  }
  const T = 1 - 0.17 * Math.cos(rad(Hbarp - 30)) + 0.24 * Math.cos(rad(2 * Hbarp))
    + 0.32 * Math.cos(rad(3 * Hbarp + 6)) - 0.20 * Math.cos(rad(4 * Hbarp - 63));
  const dTheta = 30 * Math.exp(-(((Hbarp - 275) / 25) ** 2));
  const RC = 2 * Math.sqrt((Cbarp ** 7) / (Cbarp ** 7 + 25 ** 7));
  const L50 = (Lbarp - 50) ** 2;
  const SL = 1 + (0.015 * L50) / Math.sqrt(20 + L50);
  const SC = 1 + 0.045 * Cbarp;
  const SH = 1 + 0.015 * Cbarp * T;
  const RT = -Math.sin(rad(2 * dTheta)) * RC;
  const raw = Math.sqrt((dLp / SL) ** 2 + (dCp / SC) ** 2 + (dHp / SH) ** 2 + RT * (dCp / SC) * (dHp / SH));
  return Math.round(raw * 100) / 100;
}

export function normalizeFontName(raw: string): string {
  if (typeof raw !== 'string') return '';
  return sanitizePageText(raw.replace(/^['"\s]+|['"\s]+$/g, ''), 80);
}

/** Canonical comparison key stripping next/font hashes (__Inter_e8ce0c) and Variable suffixes. */
export function canonicalFontKey(raw: string): string {
  let s = normalizeFontName(raw);
  const nextFont = /^__([a-zA-Z0-9_]+?)_[0-9a-f]{4,12}$/i.exec(s);
  if (nextFont) s = nextFont[1].replace(/_/g, ' ');
  s = s.replace(/\s+variable$/i, '').replace(/\s+/g, ' ').trim();
  return s.toLowerCase();
}

function isNextFontFallback(raw: string): boolean {
  return /_fallback(?:_[0-9a-f]+)?$/i.test(normalizeFontName(raw)) || /^__.*_fallback/i.test(normalizeFontName(raw));
}

function splitFontStack(raw: string): string[] {
  if (typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((part) => normalizeFontName(part.replace(/!important$/i, '')))
    .filter((f) => f.length > 0 && !/^var\(/i.test(f) && !NUMERIC_CSS_RE.test(f));
}

function parsePxToken(raw: string, rootFontPx = 16): number | null {
  if (typeof raw !== 'string') return null;
  const m = /^(-?\d+(?:\.\d+)?)(px|rem|em)$/i.exec(raw.trim());
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  const px = m[2].toLowerCase() === 'px' ? val : val * rootFontPx;
  return Math.round(px * 10) / 10;
}

function detectRootFontSizePx(cssText: string): number {
  const m = /(?:^|[}\s])(?:html|:root)\s*\{[^}]*?\bfont-size\s*:\s*(\d+(?:\.\d+)?)(px|%|rem|em)/i.exec(cssText);
  if (!m) return 16;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return 16;
  const unit = m[2].toLowerCase();
  if (unit === 'px') return val;
  if (unit === '%') return (val / 100) * 16;
  return val * 16;
}

function parseRadiusTokens(raw: string, rootFontPx = 16): (number | 'pill')[] {
  if (typeof raw !== 'string') return [];
  const out: (number | 'pill')[] = [];
  for (const part of (raw.split('/')[0] ?? '').trim().split(/\s+/)) {
    if (!part) continue;
    if (/^50%$|^999+px$|^100%$/i.test(part)) { out.push('pill'); continue; }
    const px = parsePxToken(part, rootFontPx);
    if (px !== null) out.push(px >= 999 ? 'pill' : px);
  }
  return out;
}

function dedupeRadius(list: (number | 'pill')[]): (number | 'pill')[] {
  const seen = new Set<string>(), out: (number | 'pill')[] = [];
  for (const item of list) {
    const key = item === 'pill' ? 'pill' : String(Math.round(item));
    if (!seen.has(key)) { seen.add(key); out.push(item === 'pill' ? 'pill' : Math.round(item * 10) / 10); }
  }
  return out;
}

const formatRadiusToken = (tok: number | 'pill'): string => (tok === 'pill' ? 'pill' : `${tok}px`);

function extractColorFromEntry(entry: unknown): string | null {
  if (!entry || typeof entry !== 'object') return null;
  const val = (entry as Partial<WeightedEntry>).value;
  if (typeof val !== 'string') return null;
  // Site digests annotate translucent colors as "#rrggbb @NN%" — never flatten them to solid targets
  if (/@\s*\d+(?:\.\d+)?%/.test(val)) return null;
  const direct = normalizeHexColor(val);
  if (direct) return direct;
  const m = /(?<!&)#[0-9a-f]{3,8}\b|rgba?\([^)]{1,64}\)|hsla?\([^)]{1,64}\)|oklch\([^)]{1,64}\)/i.exec(val);
  return m ? normalizeHexColor(m[0]) : null;
}

const isNearAnyHex = (hex: string, existing: readonly PaletteTarget[], minDe = 3): boolean =>
  existing.some((item) => deltaE2000(hex, item.hex) <= minDe);

function entryWeight(entry: unknown): number {
  const w = entry && typeof entry === 'object' ? (entry as Partial<WeightedEntry>).weight : undefined;
  return typeof w === 'number' && Number.isFinite(w) ? w : 1;
}

function extractSitePaletteTargets(digest: Partial<SiteDigest>, roles: InkRoles): PaletteTarget[] {
  const targets: PaletteTarget[] = [];
  const bg = normalizeHexColor(digest.page?.background);
  if (bg) targets.push({ role: 'background', hex: bg });
  const inks = Array.isArray(digest.ink) ? digest.ink : [];
  const bodyHex = roles.body_ink && (!bg || deltaE2000(roles.body_ink, bg) > 3) ? roles.body_ink : null;
  if (bodyHex) {
    const match = inks.find((e) => extractColorFromEntry(e) === bodyHex);
    targets.push({ role: 'ink', hex: bodyHex, weight: match ? entryWeight(match) : 1 });
  } else {
    for (const entry of inks) {
      const hex = extractColorFromEntry(entry);
      if (hex && (!bg || deltaE2000(hex, bg) > 3)) { targets.push({ role: 'ink', hex, weight: entryWeight(entry) }); break; }
    }
  }

  const fills = Array.isArray(digest.fill) ? digest.fill : [];
  for (const entry of fills) {
    const hex = extractColorFromEntry(entry);
    if (hex && !isNearAnyHex(hex, targets, 3)) {
      targets.push({ role: isChromaticHex(hex) ? 'accent' : 'surface', hex, weight: entryWeight(entry) });
      break;
    }
  }

  const accentPool: { hex: string; weight: number }[] = [];
  const themeHex = normalizeHexColor(digest.themeColor);
  if (themeHex && isChromaticHex(themeHex)) accentPool.push({ hex: themeHex, weight: Number.MAX_SAFE_INTEGER });
  for (const list of [fills, inks, Array.isArray(digest.lines) ? digest.lines : []]) {
    for (const entry of list) {
      const hex = extractColorFromEntry(entry);
      if (hex && isChromaticHex(hex)) accentPool.push({ hex, weight: entryWeight(entry) });
    }
  }
  accentPool.sort((a, b) => b.weight - a.weight);
  let accentCount = targets.filter((t) => t.role === 'accent').length;
  for (const cand of accentPool) {
    if (accentCount >= 3) break;
    if (isNearAnyHex(cand.hex, targets, 3)) continue;
    targets.push({ role: 'accent', hex: cand.hex, weight: cand.weight });
    accentCount += 1;
  }
  return targets;
}

function extractSiteFontTargets(digest: Partial<SiteDigest>): string[] {
  const entries = Array.isArray(digest.fontFamilies) ? digest.fontFamilies : [];
  const all = entries
    .filter((e): e is WeightedEntry => Boolean(e && typeof e === 'object' && typeof e.value === 'string'))
    .map((e) => ({ family: splitFontStack(e.value)[0] ?? normalizeFontName(e.value), weight: typeof e.weight === 'number' && Number.isFinite(e.weight) ? e.weight : 0 }))
    .filter((e) => e.family.length > 0 && !isNextFontFallback(e.family));
  const named = all.filter((e) => !GENERIC_FONTS.has(canonicalFontKey(e.family)));
  const pool = named.length > 0 ? named : all;
  if (pool.length === 0 && Array.isArray(digest.fontsLoaded)) {
    const loaded = digest.fontsLoaded
      .filter((f): f is string => typeof f === 'string')
      .map(normalizeFontName)
      .filter((f) => f && !isNextFontFallback(f) && !GENERIC_FONTS.has(canonicalFontKey(f)));
    return [...new Set(loaded)].slice(0, 2);
  }
  if (pool.length === 0) return [];
  const totalWeight = pool.reduce((sum, item) => sum + Math.max(0, item.weight), 0);
  const picked: string[] = [];
  const seen = new Set<string>();
  for (const item of pool) {
    const key = canonicalFontKey(item.family);
    if (!key || seen.has(key)) continue;
    if (picked.length > 0 && totalWeight > 0 && item.weight / totalWeight < 0.05) continue;
    seen.add(key);
    picked.push(item.family);
    if (picked.length >= 3) break;
  }
  return picked;
}

function extractImagePaletteTargets(raw: Record<string, unknown>): PaletteTarget[] {
  const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
  const swatches = (Array.isArray(raw.palette) ? raw.palette : []).map((item) => {
    if (!item || typeof item !== 'object') return null;
    const rec = item as Record<string, unknown>;
    const hex = normalizeHexColor(typeof rec.hex === 'string' ? rec.hex : '');
    return hex ? { hex, share: num(rec.share, 0), lum: num(rec.lum, 128), sat: num(rec.sat, 0) } : null;
  }).filter((s): s is NonNullable<typeof s> => s !== null);
  if (swatches.length === 0) return [];
  const targets: PaletteTarget[] = [{ role: 'background', hex: swatches[0].hex, weight: swatches[0].share }];
  const ink = swatches.find((s) => Math.abs(s.lum - swatches[0].lum) >= 60 && s.share >= 2 && !isNearAnyHex(s.hex, targets, 3));
  if (ink) targets.push({ role: 'ink', hex: ink.hex, weight: ink.share });
  for (const s of swatches) {
    if (targets.filter((t) => t.role === 'accent').length >= 3) break;
    if (s.sat >= 20 && s.share >= 1 && !isNearAnyHex(s.hex, targets, 3)) targets.push({ role: 'accent', hex: s.hex, weight: s.share });
  }
  return targets;
}

/** Parse either a site digest.json or an image palette.json into check targets. */
export function extractReferenceTargets(raw: unknown): ReferenceTargets {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Reference digest JSON must be an object.');
  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj.palette) && !Array.isArray(obj.ink) && !Array.isArray(obj.fill)) {
    const palette = extractImagePaletteTargets(obj);
    if (palette.length === 0) throw new Error('Image palette JSON contains no valid color swatches.');
    return { kind: 'image', palette, fonts: [], spacingPx: [], radiusTokens: [] };
  }
  if (!('ink' in obj || 'fill' in obj || 'fontFamilies' in obj || 'page' in obj)) {
    throw new Error('Unrecognized reference JSON: expected digest.json (from site) or palette.json (from image).');
  }
  const digest = obj as Partial<SiteDigest>;
  const spacingPx: number[] = [], seenSpace = new Set<number>(), rawRadii: (number | 'pill')[] = [];
  for (const entry of Array.isArray(digest.spacing) ? digest.spacing : []) {
    if (!entry || typeof entry !== 'object' || typeof entry.value !== 'string') continue;
    const px = parsePxToken(entry.value);
    if (px !== null && !seenSpace.has(Math.round(px))) { seenSpace.add(Math.round(px)); spacingPx.push(px); if (spacingPx.length >= 6) break; }
  }
  for (const entry of Array.isArray(digest.radius) ? digest.radius : []) {
    if (entry && typeof entry === 'object' && typeof entry.value === 'string') rawRadii.push(...parseRadiusTokens(entry.value));
  }
  const inkRoles = resolveDigestInkRoles(digest);
  const targets: ReferenceTargets = {
    kind: 'site', palette: extractSitePaletteTargets(digest, inkRoles), fonts: extractSiteFontTargets(digest),
    spacingPx, radiusTokens: dedupeRadius(rawRadii).slice(0, 4), inkRoles,
  };
  if (!targets.palette.length && !targets.fonts.length && !targets.spacingPx.length && !targets.radiusTokens.length) {
    throw new Error('Reference digest contains no measurable palette, font, spacing, or radius targets.');
  }
  return targets;
}

function scanColorsFromText(text: string, out: Set<string>, includeKeywords = false): void {
  const colorRe = /(?<!&)#[0-9a-f]{3,8}\b|rgba?\([^)]{1,64}\)|hsla?\([^)]{1,64}\)|oklch\([^)]{1,64}\)/gi;
  for (const m of text.matchAll(colorRe)) {
    const hex = normalizeHexColor(m[0]);
    if (hex) out.add(hex);
  }
  if (includeKeywords) {
    for (const m of text.matchAll(/\b(white|black)\b/gi)) {
      const hex = normalizeHexColor(m[1]);
      if (hex) out.add(hex);
    }
  }
}

/** Linear-time CSS declaration scanner: extracts only from declaration values, never selectors. */
function stripDelimited(text: string, open: string, close: string): string {
  let out = '', pos = 0;
  while (pos < text.length) {
    const start = text.indexOf(open, pos);
    if (start === -1) return out + text.slice(pos);
    out += text.slice(pos, start) + ' ';
    const end = text.indexOf(close, start + open.length);
    if (end === -1) return out;
    pos = end + close.length;
  }
  return out;
}

/** Linear-time extractor/stripper for HTML <style> or <script> blocks without backtracking on unclosed tags. */
function splitTagBlocks(html: string, tagName: 'style' | 'script'): { stripped: string; blocks: string[] } {
  const lower = html.toLowerCase(), openPrefix = '<' + tagName, closeTag = '</' + tagName + '>';
  const blocks: string[] = [];
  let stripped = '', pos = 0;
  while (pos < html.length) {
    const openIdx = lower.indexOf(openPrefix, pos);
    if (openIdx === -1) { stripped += html.slice(pos); break; }
    const afterName = lower[openIdx + openPrefix.length] ?? '';
    if (afterName !== '>' && !/\s|\//.test(afterName)) { stripped += html.slice(pos, openIdx + openPrefix.length); pos = openIdx + openPrefix.length; continue; }
    const gtIdx = lower.indexOf('>', openIdx + openPrefix.length);
    if (gtIdx === -1) { stripped += html.slice(pos); break; }
    stripped += html.slice(pos, openIdx) + ' ';
    const closeIdx = lower.indexOf(closeTag, gtIdx + 1);
    if (closeIdx === -1) { blocks.push(html.slice(gtIdx + 1)); break; }
    blocks.push(html.slice(gtIdx + 1, closeIdx));
    pos = closeIdx + closeTag.length;
  }
  return { stripped, blocks };
}

function scanCssTokens(
  cssText: string, colors: Set<string>, fonts: Set<string>,
  spacing: Set<number>, radii: (number | 'pill')[], rootFontPx = 16,
): void {
  const clean = stripDelimited(cssText, '/*', '*/');
  const effectiveRoot = rootFontPx === 16 ? detectRootFontSizePx(clean) : rootFontPx;
  const declRe = /(?:^|[;{\r\n])[ \t]*(--[a-zA-Z0-9_-]+|[a-zA-Z-]+)[ \t]*:[ \t]*([^;{}]+)/g;
  for (const m of clean.matchAll(declRe)) {
    const prop = m[1].toLowerCase();
    const val = m[2].trim();
    if (!val) continue;
    const isCustom = prop.startsWith('--');
    const keywordOk = isCustom || COLOR_PROP_RE.test(prop);
    scanColorsFromText(val, colors, keywordOk);

    if (prop === 'font-family' || (isCustom && /(?:font|type)/.test(prop) && !NON_FAMILY_VAR_RE.test(prop))) {
      for (const fam of splitFontStack(val)) fonts.add(fam);
    }
    if (SPACE_PROP_RE.test(prop) || (isCustom && /(?:space|spacing|gap)/.test(prop))) {
      for (const tok of val.split(/[\s,/]+/)) {
        const px = parsePxToken(tok, effectiveRoot);
        if (px !== null) spacing.add(px);
      }
    }
    if (RADIUS_PROP_RE.test(prop) || (isCustom && /(?:radius|rounded)/.test(prop))) {
      radii.push(...parseRadiusTokens(val, effectiveRoot));
    }
  }
}

function readAttrValue(tagAttrs: string, attrName: string): string | null {
  const re = new RegExp(`(?:^|[\\s/])${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`, 'i');
  const m = re.exec(tagAttrs);
  if (!m) return null;
  return (m[1] ?? m[2] ?? m[3] ?? '').trim();
}

function extractExternalScriptUrls(html: string): string[] {
  const out: string[] = [];
  const baseMatch = /<base\b([^>]*)>/i.exec(html);
  const baseHref = baseMatch ? readAttrValue(baseMatch[1], 'href') : null;
  const pushExt = (raw: string | null) => {
    const v = (raw ?? '').trim();
    if (!v) return;
    let ext: string | null = null;
    if (/^https?:\/\//i.test(v)) ext = redactUrlForArtifact(v);
    else if (v.startsWith('//')) ext = redactUrlForArtifact('https:' + v);
    else if (baseHref && (/^https?:\/\//i.test(baseHref) || baseHref.startsWith('//'))) {
      try {
        const resolved = new URL(v, baseHref.startsWith('//') ? 'https:' + baseHref : baseHref);
        if (resolved.protocol === 'http:' || resolved.protocol === 'https:') ext = redactUrlForArtifact(resolved.toString());
      } catch { /* ignore invalid base */ }
    }
    if (ext && !out.includes(ext)) out.push(ext);
  };
  for (const m of html.matchAll(/<script\b([^>]*)>/gi)) pushExt(readAttrValue(m[1], 'src'));
  for (const m of html.matchAll(/<link\b([^>]*)>/gi)) {
    const rels = (readAttrValue(m[1], 'rel') ?? '').toLowerCase().split(/\s+/);
    if (rels.includes('modulepreload') || (rels.includes('preload') && (readAttrValue(m[1], 'as') ?? '').toLowerCase() === 'script')) {
      pushExt(readAttrValue(m[1], 'href'));
    }
  }
  for (const block of splitTagBlocks(html, 'script').blocks) {
    for (const m of block.matchAll(/(?:\bimport\s*(?:[^'"\n;]{0,120}\bfrom\s*)?|\bimport\s*\(\s*)(["'])((?:https?:)?\/\/[^"'\s)]+)\1/gi)) pushExt(m[2]);
  }
  return out;
}

function inspectHtmlHygiene(activeHtml: string, cssCombined: string): SpecimenHygiene {
  const issues: string[] = [];
  const externalCdnScripts = extractExternalScriptUrls(activeHtml);
  if (externalCdnScripts.length > 0) issues.push(`External script(s) found: ${externalCdnScripts.join(', ')}`);
  const hasMotion = /@keyframes\b|(?:transition|animation)(?:-duration)?\s*:/i.test(cssCombined);
  const hasReducedMotion = hasMotion ? /prefers-reduced-motion/i.test(cssCombined) : null;
  if (hasMotion && !hasReducedMotion) issues.push('Animations/transitions defined without @media (prefers-reduced-motion: reduce).');
  const noScripts = splitTagBlocks(activeHtml, 'script').stripped;
  const noStyles = splitTagBlocks(noScripts, 'style').stripped;
  const hasInteractive = /<(?:button|a|input|select|textarea)\b|\bdata-copy\b|\bdata-token\b/i.test(noStyles);
  const hasFocusVisible = hasInteractive ? /:focus-visible\b/i.test(cssCombined) : null;
  if (hasInteractive && !hasFocusVisible) issues.push('Interactive controls present without :focus-visible styling.');
  const visibleText = noStyles.replace(/<[^>]+>/g, ' ');
  const placeholders: string[] = [];
  for (const m of visibleText.matchAll(/\b(?:TODO|TBD|FIXME)\b/g)) {
    if (!placeholders.includes(m[0])) placeholders.push(m[0]);
  }
  for (const m of visibleText.matchAll(/\blorem ipsum\b/gi)) {
    if (!placeholders.includes(m[0])) placeholders.push(m[0]);
  }
  if (placeholders.length > 0) issues.push(`Placeholder text in visible markup: ${placeholders.join(', ')}`);
  const canvasPieces = [...noStyles.matchAll(/\bdata-piece\s*=\s*(?:"[^"]+"|'[^']+')/gi)].length;
  return { status: issues.length > 0 ? 'warn' : 'pass', externalCdnScripts, placeholders, hasReducedMotion, hasFocusVisible, canvasPieces, issues };
}

function matchQuotedAttrValues(html: string, attrPattern: string): string[] {
  const out: string[] = [];
  const dq = new RegExp(`\\b(?:${attrPattern})\\s*=\\s*"([^"]*)"`, 'gi');
  const sq = new RegExp(`\\b(?:${attrPattern})\\s*=\\s*'([^']*)'`, 'gi');
  for (const m of html.matchAll(dq)) out.push(m[1]);
  for (const m of html.matchAll(sq)) out.push(m[1]);
  return out;
}

function extractFromHtmlOrCss(text: string, kind: 'html' | 'css'): ExtractedArtifactTokens {
  const colors = new Set<string>(), fonts = new Set<string>(), spacing = new Set<number>();
  const radii: (number | 'pill')[] = [];
  if (kind === 'css') {
    scanCssTokens(text, colors, fonts, spacing, radii);
    return { kind, colors: [...colors], fonts: [...fonts], spacingPx: [...spacing], radiusTokens: dedupeRadius(radii), hygiene: { ...EMPTY_HYGIENE }, bodyColor: extractBodyInkColorFromCss(text) };
  }
  const activeHtml = stripDelimited(text, '<!--', '-->');
  const noScripts = splitTagBlocks(activeHtml, 'script').stripped;
  const styleSplit = splitTagBlocks(noScripts, 'style');
  const styleBlocks = styleSplit.blocks;
  const rootFontPx = detectRootFontSizePx(styleBlocks.join('\n'));
  const cssParts: string[] = [...styleBlocks];
  for (const block of styleBlocks) scanCssTokens(block, colors, fonts, spacing, radii, rootFontPx);
  for (const inlineStyle of matchQuotedAttrValues(styleSplit.stripped, 'style')) {
    cssParts.push(inlineStyle);
    scanCssTokens(inlineStyle, colors, fonts, spacing, radii, rootFontPx);
  }
  const cssCombined = cssParts.join(';\n');
  for (const val of matchQuotedAttrValues(styleSplit.stripped, 'data-(?:copy|token|hex|color|contrast-fg|contrast-bg|contrast-on)')) {
    scanColorsFromText(val, colors, true);
  }
  for (const val of matchQuotedAttrValues(styleSplit.stripped, 'data-font')) {
    for (const fam of splitFontStack(val)) fonts.add(fam);
  }
  for (const m of styleSplit.stripped.matchAll(/fonts\.googleapis\.com\/css2?\?[^"'\s>]+/gi)) {
    for (const famMatch of m[0].matchAll(/(?:\?|&|&amp;)family=([^&:"'\s>]+)/gi)) {
      let decoded: string;
      try { decoded = decodeURIComponent(famMatch[1].replace(/\+/g, ' ')); }
      catch { continue; }
      for (const fam of splitFontStack(decoded)) fonts.add(fam);
    }
  }
  return {
    kind, colors: [...colors], fonts: [...fonts], spacingPx: [...spacing],
    radiusTokens: dedupeRadius(radii), hygiene: inspectHtmlHygiene(activeHtml, cssCombined),
    bodyColor: extractBodyInkColorFromHtml(text),
  };
}

function extractFromDesignMd(text: string): ExtractedArtifactTokens {
  const doc = parseDesignMd(text);
  const flat = tokensFlat(doc.frontmatter);
  const colors = new Set<string>(), fonts = new Set<string>(), spacing = new Set<number>();
  const radii: (number | 'pill')[] = [];
  for (const [key, val] of Object.entries(flat.tokens)) {
    if (key.startsWith('colors.')) scanColorsFromText(val, colors, true);
    else if (key.startsWith('typography.') && (/\.(?:fontFamily|font|family)$/i.test(key) || !key.includes('.', 11))) {
      for (const fam of splitFontStack(val)) fonts.add(fam);
    } else if (key.startsWith('spacing.')) {
      for (const tok of val.split(/[\s,/]+/)) { const px = parsePxToken(tok); if (px !== null) spacing.add(px); }
    } else if (key.startsWith('rounded.') || key.startsWith('radius.') || key.startsWith('radii.')) {
      radii.push(...parseRadiusTokens(val));
    }
  }
  for (const sec of doc.sections) {
    const h = sec.heading.toLowerCase();
    if (h.includes('color')) scanColorsFromText(sec.body, colors, true);
    if (h.includes('typograph') || h.includes('font')) {
      for (const m of sec.body.matchAll(/`([^`\n]{2,60})`/g)) {
        const cand = normalizeFontName(m[1]);
        if (cand && !/[#:;{}()=]/.test(cand) && !/^\d/.test(cand)) for (const fam of splitFontStack(cand)) fonts.add(fam);
      }
      for (const m of sec.body.matchAll(/font-family\s*:\s*([^;\n]+)/gi)) for (const fam of splitFontStack(m[1])) fonts.add(fam);
    }
    if (h.includes('spacing') || h.includes('layout')) {
      for (const m of sec.body.matchAll(/\b(\d+(?:\.\d+)?(?:px|rem))\b/gi)) { const px = parsePxToken(m[1]); if (px !== null) spacing.add(px); }
    }
    if (h.includes('shape') || h.includes('radius') || h.includes('elevation') || h.includes('component')) {
      for (const m of sec.body.matchAll(/\b(\d+(?:\.\d+)?(?:px|rem)|50%|pill)\b/gi)) {
        if (m[1].toLowerCase() === 'pill') radii.push('pill'); else radii.push(...parseRadiusTokens(m[1]));
      }
    }
  }
  if (colors.size === 0) scanColorsFromText(text, colors, false);
  return { kind: 'design-md', colors: [...colors], fonts: [...fonts], spacingPx: [...spacing], radiusTokens: dedupeRadius(radii), hygiene: { ...EMPTY_HYGIENE } };
}

export function detectArtifactKind(filePath: string, content: string): ArtifactKind {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.md' || ext === '.markdown') return 'design-md';
  if (ext === '.css') return 'css';
  if (ext === '.html' || ext === '.htm') return 'html';
  if (/<!doctype\s+html|<html\b|<style\b/i.test(content)) return 'html';
  if (/^---\r?\n[\s\S]+?\r?\n---/.test(content)) return 'design-md';
  return 'css';
}

export function extractArtifactTokens(filePath: string, content: string): ExtractedArtifactTokens {
  const kind = detectArtifactKind(filePath, content);
  return kind === 'design-md' ? extractFromDesignMd(content) : extractFromHtmlOrCss(content, kind);
}

function evaluatePalette(
  targets: readonly PaletteTarget[], artifactColors: readonly string[],
  maxDeltaE: number, exactHex: boolean, failures: string[],
  bodyCheck?: { bodyColor: string | null; mutedInk: string | null },
): PaletteSummary {
  if (targets.length === 0) {
    return { status: 'skipped', maxObservedDeltaE: null, exactMatches: 0, matchedCount: 0, totalCount: 0, items: [] };
  }
  const items: PaletteMatchItem[] = [];
  let maxObservedDeltaE: number | null = null, exactMatches = 0, matchedCount = 0;
  for (const target of targets) {
    let bestHex: string | null = null, bestDe = Number.POSITIVE_INFINITY;
    const useBodyInk = target.role === 'ink' && Boolean(bodyCheck?.bodyColor);
    if (useBodyInk) { bestHex = bodyCheck!.bodyColor; bestDe = deltaE2000(target.hex, bestHex!); }
    else { for (const cand of artifactColors) { const de = deltaE2000(target.hex, cand); if (de < bestDe) { bestDe = de; bestHex = cand; if (de === 0) break; } } }
    const exact = bestHex !== null && bestHex.toLowerCase() === target.hex.toLowerCase();
    const deltaE = bestHex !== null ? bestDe : null;
    const passed = exactHex ? exact : (deltaE !== null && deltaE <= maxDeltaE);
    if (exact) exactMatches += 1;
    if (passed) matchedCount += 1;
    if (deltaE !== null && (maxObservedDeltaE === null || deltaE > maxObservedDeltaE)) maxObservedDeltaE = deltaE;
    items.push({ role: target.role, expected: target.hex, matched: bestHex, deltaE, exact, passed });
    if (!passed) {
      const lim = exactHex ? 'exact hex' : 'Delta-E <= ' + maxDeltaE;
      const mutedHit = useBodyInk && bestHex && bodyCheck?.mutedInk && deltaE2000(bestHex, bodyCheck.mutedInk) <= Math.max(maxDeltaE, 6);
      failures.push(mutedHit
        ? 'Palette body_ink ' + target.hex + ' missed: body text is bound to muted_ink ' + bestHex + ' (matches ' + bodyCheck!.mutedInk + ', Delta-E ' + deltaE + '; limit ' + lim + ').'
        : useBodyInk ? 'Palette body_ink ' + target.hex + ' missed: body text uses ' + bestHex + ' (Delta-E ' + deltaE + '; limit ' + lim + ').'
        : 'Palette ' + target.role + ' ' + target.hex + ' missed (' + (bestHex ? 'closest ' + bestHex + ' (Delta-E ' + deltaE + ')' : 'no colors extracted from artifact') + '; limit ' + lim + ').');
    }
  }
  return { status: matchedCount === items.length ? 'pass' : 'fail', maxObservedDeltaE, exactMatches, matchedCount, totalCount: items.length, items };
}

function evaluateFonts(
  expected: readonly string[], artifactFonts: readonly string[], minCoverage: number, failures: string[],
): CoverageSummary {
  if (expected.length === 0) return { status: 'skipped', expected: [], matched: [], missing: [], coverage: 1 };
  const keys = new Set(artifactFonts.map(canonicalFontKey).filter(Boolean));
  const matched = expected.filter((f) => keys.has(canonicalFontKey(f)));
  const missing = expected.filter((f) => !keys.has(canonicalFontKey(f)));
  const coverage = Math.round((matched.length / expected.length) * 1000) / 1000;
  const primaryOk = matched.some((f) => canonicalFontKey(f) === canonicalFontKey(expected[0]));
  const status: CheckStatus = primaryOk && coverage >= minCoverage ? 'pass' : 'fail';
  if (status === 'fail') {
    failures.push(`Font family mismatch: missing ${missing.join(', ')} (coverage ${Math.round(coverage * 100)}%, required >= ${Math.round(minCoverage * 100)}%).`);
  }
  return { status, expected: [...expected], matched, missing, coverage };
}

function evaluateNumericCoverage<T>(
  label: string, expected: readonly T[], format: (v: T) => string,
  matches: (v: T) => boolean, minCoverage: number, failures: string[],
): CoverageSummary {
  if (expected.length === 0) return { status: 'skipped', expected: [], matched: [], missing: [], coverage: 1 };
  const matched: string[] = [], missing: string[] = [];
  for (const item of expected) (matches(item) ? matched : missing).push(format(item));
  const coverage = Math.round((matched.length / expected.length) * 1000) / 1000;
  const status: CheckStatus = coverage >= minCoverage ? 'pass' : 'fail';
  if (status === 'fail') {
    failures.push(`${label} coverage ${Math.round(coverage * 100)}% below ${Math.round(minCoverage * 100)}% (missing: ${missing.join(', ')}).`);
  }
  return { status, expected: expected.map(format), matched, missing, coverage };
}

/** Pure in-memory comparison between extracted artifact tokens and reference targets. */
export function evaluateDesignFidelity(
  artifactPath: string, artifact: ExtractedArtifactTokens,
  reference: ReferenceTargets | null, digestPath: string | null, opts: CheckOptions = {},
): DesignMeasureCheckResult {
  const exactHex = Boolean(opts.exactHex), maxDeltaE = exactHex ? 0 : (opts.maxDeltaE ?? DEFAULT_MAX_DELTA_E);
  const minFontCoverage = opts.minFontCoverage ?? DEFAULT_MIN_FONT_COVERAGE;
  const minSpacingCoverage = opts.minSpacingCoverage ?? DEFAULT_MIN_SPACING_COVERAGE;
  const minRadiusCoverage = opts.minRadiusCoverage ?? DEFAULT_MIN_RADIUS_COVERAGE;
  const failures: string[] = [], warnings: string[] = [];
  if (!reference) warnings.push('No --digest supplied; ran specimen hygiene only without reference fidelity comparison.');
  const bodyCheck = reference?.kind === 'site' && artifact.bodyColor ? { bodyColor: artifact.bodyColor, mutedInk: reference.inkRoles?.muted_ink ?? null } : undefined;
  const palette = evaluatePalette(reference?.palette ?? [], artifact.colors, maxDeltaE, exactHex, failures, bodyCheck);
  const fonts = evaluateFonts(reference?.fonts ?? [], artifact.fonts, minFontCoverage, failures);
  const spacing = evaluateNumericCoverage('Spacing', reference?.spacingPx ?? [], (n) => `${n}px`, (t) => artifact.spacingPx.some((c) => Math.abs(c - t) <= 1), minSpacingCoverage, failures);
  const radius = evaluateNumericCoverage('Border-radius', reference?.radiusTokens ?? [], formatRadiusToken, (t) => t === 'pill' ? artifact.radiusTokens.includes('pill') : artifact.radiusTokens.some((c) => typeof c === 'number' && Math.abs(c - t) <= 1), minRadiusCoverage, failures);
  const hygiene: SpecimenHygiene = { ...artifact.hygiene, issues: [...artifact.hygiene.issues] };
  if (hygiene.issues.length > 0) {
    if (Boolean(opts.strictSpecimen) || !reference) { hygiene.status = 'fail'; failures.push(...hygiene.issues); }
    else warnings.push(...hygiene.issues);
  }
  return {
    ok: failures.length === 0, artifactPath, artifactKind: artifact.kind, digestPath, referenceKind: reference?.kind ?? 'none',
    thresholds: { maxDeltaE, exactHex, minFontCoverage, minSpacingCoverage, minRadiusCoverage },
    palette, fonts, spacing, radius, hygiene, failures, warnings,
  };
}

/** Read artifact + optional reference digest.json/palette.json from disk and verify fidelity. */
export function checkDesignArtifact(artifactPathRaw: string, opts: CheckOptions = {}): DesignMeasureCheckResult {
  const artifactFile = readRegularFileNoFollow(artifactPathRaw, 'artifact');
  const artifactPath = artifactFile.resolved;
  const extracted = extractArtifactTokens(artifactPath, artifactFile.content);
  let digestPath: string | null = null;
  let reference: ReferenceTargets | null = null;
  if (opts.digestPath) {
    const digestFile = readRegularFileNoFollow(opts.digestPath, 'digest');
    digestPath = digestFile.resolved;
    let parsed: unknown;
    try { parsed = JSON.parse(digestFile.content); }
    catch (err) { throw new Error(`Failed to parse digest JSON at ${digestPath}: ${err instanceof Error ? err.message : String(err)}`); }
    reference = extractReferenceTargets(parsed);
  } else if (extracted.kind !== 'html') {
    throw new Error('Checking a DESIGN.md or CSS file requires --digest <digest.json|palette.json>.');
  }
  return evaluateDesignFidelity(artifactPath, extracted, reference, digestPath, opts);
}

/** Human-readable plain-English summary for CLI output. */
export function formatCheckText(res: DesignMeasureCheckResult): string {
  const lines: string[] = [
    `DESIGN_MEASURE_CHECK: ${res.ok ? 'PASS' : 'FAIL'}`,
    `Artifact: ${res.artifactPath} (${res.artifactKind})`,
  ];
  if (res.digestPath) lines.push(`Reference: ${res.digestPath} (${res.referenceKind})`);
  if (res.palette.status !== 'skipped') {
    const maxDe = res.palette.maxObservedDeltaE === null ? 'n/a' : res.palette.maxObservedDeltaE.toFixed(2);
    lines.push(`Palette [${res.palette.status.toUpperCase()}]: ${res.palette.matchedCount}/${res.palette.totalCount} matched (${res.palette.exactMatches} exact hex, max Delta-E ${maxDe}, limit ${res.thresholds.exactHex ? 'exact' : res.thresholds.maxDeltaE})`);
    for (const item of res.palette.items) {
      const deStr = item.deltaE === null ? 'n/a' : item.deltaE.toFixed(2);
      lines.push(`  - ${item.role.padEnd(10)} expected ${item.expected} -> ${item.matched ?? 'none'} (Delta-E ${deStr}${item.exact ? ', exact' : ''}) [${item.passed ? 'ok' : 'FAIL'}]`);
    }
  }
  for (const [name, sec] of [['Fonts', res.fonts], ['Spacing', res.spacing], ['Radius', res.radius]] as const) {
    if (sec.status === 'skipped') continue;
    const miss = sec.missing.length ? ` missing=[${sec.missing.join(', ')}]` : '';
    lines.push(`${name} [${sec.status.toUpperCase()}]: ${sec.matched.length}/${sec.expected.length} (${Math.round(sec.coverage * 100)}%)${miss}`);
  }
  if (res.hygiene.status !== 'skipped') {
    lines.push(`Hygiene [${res.hygiene.status.toUpperCase()}]: pieces=${res.hygiene.canvasPieces} cdnScripts=${res.hygiene.externalCdnScripts.length} placeholders=${res.hygiene.placeholders.length}`);
  }
  for (const w of res.warnings) lines.push(`WARN: ${w}`);
  for (const f of res.failures) lines.push(`FAIL: ${f}`);
  return lines.join('\n');
}
