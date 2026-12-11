/**
 * Self-contained browser evaluation scripts for gstack-design-measure.
 *
 * Clean-room TypeScript port of ibelick/skills (skills/extract-taste/measure.mjs
 * at aa3806d9, MIT, Copyright (c) 2026 Julien Thibeaut; see NOTICE.md and
 * licenses/MIT-ibelick.txt).
 */
import { BLIND_SPOT_THRESHOLD_PCT } from './design-measure-digest';

function digestHelpersChunk(): string[] {
  return [
    '  const vw = Math.max(1, window.innerWidth || 1440);',
    '  const vh = Math.max(1, window.innerHeight || 900);',
    "  const clean = (s, max) => String(s || '').replace(/[\\x00-\\x1f\\x7f]+/g, ' ').replace(/═{2,}/g, '===').replace(/(?:BEGIN|END)\\s+UNTRUSTED\\s+WEB\\s+CONTENT/gi, '[redacted-marker]').replace(/\\s+/g, ' ').trim().slice(0, max);",
    '  const normColor = (raw) => {',
    '    if (!raw) return null;',
    '    const t = String(raw).trim();',
    "    if (!t || t.toLowerCase() === 'transparent') return null;",
    '    const m = t.match(/^rgba?\\(([^)]+)\\)$/i);',
    '    if (m) {',
    '      const p = m[1].split(/[\\s,/]+/).filter(Boolean);',
    '      if (p.length < 3) return null;',
    "      const n = p.slice(0, 3).map((x) => x.endsWith('%') ? (parseFloat(x) / 100) * 255 : parseFloat(x));",
    '      if (n.some((v) => !Number.isFinite(v))) return null;',
    '      let a = 1;',
    "      if (p.length >= 4) { a = p[3].endsWith('%') ? parseFloat(p[3]) / 100 : parseFloat(p[3]); if (!Number.isFinite(a)) a = 1; }",
    '      if (a <= 0) return null;',
    "      const h = '#' + n.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');",
    "      return a < 1 ? h + ' @' + Math.round(a * 100) + '%' : h;",
    '    }',
    '    const sh = t.match(/^#([0-9a-f]{3})$/i);',
    "    if (sh) { const c = sh[1].toLowerCase(); return '#' + c[0] + c[0] + c[1] + c[1] + c[2] + c[2]; }",
    '    if (/^#[0-9a-f]{6}$/i.test(t)) return t.toLowerCase();',
    '    return clean(t, 60);',
    '  };',
    "  const scrubUrl = (u) => { const t = String(u || '').trim(); if (/^data:/i.test(t)) return 'data-uri'; if (/^[a-z][a-z0-9+.-]*:\\/\\//i.test(t)) { try { const p = new URL(t); return p.origin + p.pathname; } catch { return t.replace(/^([a-z][a-z0-9+.-]*:\\/\\/)[^/@]+@/i, '$1').split(/[?#]/)[0]; } } return t.split(/[?#]/)[0]; };",
    "  const scrubCss = (s) => String(s || '').replace(/url\\(\\s*(['\"]?)([^)'\"]+)\\1\\s*\\)/gi, (_, _q, u) => 'url(' + scrubUrl(u) + ')').replace(/url\\(\\s*(['\"]?)([^)'\"]+)$/gi, (_, _q, u) => 'url(' + scrubUrl(u) + ')');",
    '  const tally = () => new Map();',
    '  const add = (m, k, w, sample) => { if (!k || !(w > 0)) return; const e = m.get(k) || { n: 0, sample }; e.n += w; if (!e.sample && sample) e.sample = sample; m.set(k, e); };',
    '  const top = (m, limit) => [...m.entries()].sort((a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0])).slice(0, limit).map(([value, e]) => e.sample ? { value, weight: Math.round(e.n), sample: e.sample } : { value, weight: Math.round(e.n) });',
  ];
}

function digestElementWalkChunk(): string[] {
  return [
    '  const fams = tally(), type = tally(), ink = tally(), fill = tally(), line = tally(), radius = tally(), shadow = tally(), space = tally(), widths = tally(), trans = tally(), anim = tally(), grads = tally(), filters = tally();',
    '  const headings = [], smallTouchTargets = [], usedAnims = new Set();',
    '  let textChars = 0;',
    "  for (const el of document.querySelectorAll('*')) {",
    '    const cs = getComputedStyle(el);',
    "    for (const n of String(cs.animationName || '').split(',')) { const nm = n.trim(); if (nm && nm !== 'none') usedAnims.add(nm); }",
    '  }',
    "  const bodyEls = document.body ? document.body.querySelectorAll('*') : [];",
    '  for (const el of bodyEls) {',
    '    const cs = getComputedStyle(el);',
    "    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) continue;",
    '    const r = el.getBoundingClientRect();',
    '    if (r.width < 1 || r.height < 1) continue;',
    '    const tag = el.tagName.toLowerCase();',
    "    let own = '';",
    "    for (const node of el.childNodes) if (node.nodeType === 3) own += node.textContent || '';",
    '    own = clean(own, 4000);',
    '    if (own) {',
    '      textChars += own.length;',
    "      const fam = clean((cs.fontFamily || '').split(',')[0].replace(/[\"']/g, ''), 60);",
    '      const fs = parseFloat(cs.fontSize) || 16;',
    "      const ls = cs.letterSpacing === 'normal' || !cs.letterSpacing ? '0' : (parseFloat(cs.letterSpacing) / fs).toFixed(3) + 'em';",
    "      const lh = cs.lineHeight === 'normal' || !cs.lineHeight ? 'normal' : (parseFloat(cs.lineHeight) / fs).toFixed(2);",
    "      const tt = cs.textTransform && cs.textTransform !== 'none' ? ' ' + cs.textTransform : '';",
    "      const it = cs.fontStyle && cs.fontStyle !== 'normal' ? ' ' + cs.fontStyle : '';",
    '      add(fams, fam, own.length, own.slice(0, 48));',
    "      add(type, fam + ' · ' + fs + 'px/' + lh + ' · ' + cs.fontWeight + ' · ls ' + ls + tt + it + ' · ' + tag, own.length, own.slice(0, 48));",
    '      add(ink, normColor(cs.color), own.length);',
    '    }',
    '    if (/^h[1-6]$/.test(tag) && headings.length < 60) {',
    '      const ht = clean(el.textContent, 60);',
    '      if (ht) headings.push({ tag: tag.toUpperCase(), text: ht, size: cs.fontSize, weight: cs.fontWeight, lineHeight: cs.lineHeight });',
    '    }',
    "    if ((tag === 'a' || tag === 'button' || tag === 'input' || el.getAttribute('role') === 'button') && smallTouchTargets.length < 20 && (r.width < 44 || r.height < 44)) {",
    '      smallTouchTargets.push({ tag: tag.toUpperCase(), text: clean(el.textContent, 30), width: Math.round(r.width), height: Math.round(r.height) });',
    '    }',
    '    const area = (Math.min(r.width, vw) * Math.min(r.height, 4000)) / 1000;',
    '    add(fill, normColor(cs.backgroundColor), area);',
    "    if (cs.backgroundImage && cs.backgroundImage.includes('gradient')) add(grads, clean(scrubCss(cs.backgroundImage), 160), 1);",
    "    for (const s of ['Top', 'Right', 'Bottom', 'Left']) {",
    "      const bc = normColor(cs['border' + s + 'Color']);",
    "      if (parseFloat(cs['border' + s + 'Width']) > 0 && cs['border' + s + 'Style'] !== 'none' && bc) add(line, parseFloat(cs['border' + s + 'Width']) + 'px ' + bc, 1);",
    '    }',
    "    if (cs.borderTopLeftRadius && cs.borderTopLeftRadius !== '0px') add(radius, clean(cs.borderRadius, 60), 1, tag);",
    "    if (cs.boxShadow && cs.boxShadow !== 'none') add(shadow, clean(cs.boxShadow, 120), 1, tag);",
    "    if (cs.filter && cs.filter !== 'none') add(filters, 'filter: ' + clean(scrubCss(cs.filter), 100), 1);",
    "    if (cs.backdropFilter && cs.backdropFilter !== 'none') add(filters, 'backdrop-filter: ' + clean(scrubCss(cs.backdropFilter), 100), 1);",
    "    for (const p of ['paddingTop', 'paddingBottom', 'paddingLeft', 'paddingRight', 'rowGap', 'columnGap', 'marginTop', 'marginBottom']) {",
    "      const v = parseFloat(cs[p]); if (Number.isFinite(v) && v > 0) add(space, v + 'px', 1);",
    '    }',
    "    if (cs.maxWidth && cs.maxWidth !== 'none' && r.width > 240) add(widths, clean(cs.maxWidth, 40), 1);",
    "    if (cs.transitionDuration && cs.transitionDuration.split(',').some((d) => parseFloat(d) > 0)) {",
    "      add(trans, clean(cs.transitionProperty, 60) + ' ' + cs.transitionDuration.split(',')[0].trim() + ' ' + String(cs.transitionTimingFunction || '').split(/,(?![^(]*\\))/)[0].trim(), 1);",
    '    }',
    "    if (cs.animationName && cs.animationName !== 'none') add(anim, clean(cs.animationName, 60) + ' ' + cs.animationDuration + ' ' + cs.animationTimingFunction + ' ' + cs.animationIterationCount, 1);",
    '  }',
  ];
}

function digestSheetsAndReturnChunk(): string[] {
  return [
    '  const faces = new Set(), varMap = new Map(), keyframes = [], unusedSet = new Set();',
    "  const mediaOk = (m) => { const s = String(m || '').trim(); if (!s || s === 'all' || s === 'screen') return true; try { return typeof matchMedia === 'function' ? matchMedia(s).matches : !/\bprint\b/i.test(s); } catch { return true; } };",
    '  const rootCs = document.documentElement ? getComputedStyle(document.documentElement) : null;',
    '  const bodyCs = document.body ? getComputedStyle(document.body) : null;',
    '  for (const sheet of document.styleSheets || []) {',
    '    if (sheet.disabled || (sheet.media && !mediaOk(sheet.media.mediaText))) continue;',
    '    let rules; try { rules = sheet.cssRules; } catch { continue; }',
    '    const walk = (list) => {',
    '      for (const r of list || []) {',
    '        if (r.type === 4) { if (mediaOk(r.conditionText || (r.media && r.media.mediaText)) && r.cssRules) walk(r.cssRules); continue; }',
    '        if (r.type === 5) {',
    "          const srcMatch = String(r.style.getPropertyValue('src') || '').match(/url\\(([^)]+)\\)/);",
    "          const rawSrc = srcMatch ? srcMatch[1].replace(/[\"']/g, '').trim() : '';",
    "          const file = !rawSrc ? '' : /^data:/i.test(rawSrc) ? 'data-uri' : (() => { try { return new URL(rawSrc, location.href).pathname.split('/').pop() || ''; } catch { return rawSrc.split(/[?#]/)[0].split('/').pop() || ''; } })();",
    "          faces.add(clean(r.style.getPropertyValue('font-family') + ' ' + (r.style.getPropertyValue('font-weight') || '') + ' ' + file, 120));",
    '        } else if (r.type === 7) {',
    "          if (usedAnims.has(r.name)) { if (keyframes.length < 20) keyframes.push(clean(scrubCss(r.cssText), 300)); }",
    '          else if (unusedSet.size < 30) unusedSet.add(clean(r.name, 80));',
    '        } else if (r.selectorText && /^(:root|html|body)$/.test(String(r.selectorText).trim())) {',
    "          const liveCs = String(r.selectorText).trim() === 'body' ? (bodyCs || rootCs) : rootCs;",
    "          for (const p of r.style) if (p.startsWith('--') && (varMap.has(p) || varMap.size < 120)) { const liveVal = liveCs && typeof liveCs.getPropertyValue === 'function' ? liveCs.getPropertyValue(p).trim() : ''; const rawVal = liveVal || r.style.getPropertyValue(p).trim(); varMap.set(p, clean(p + ': ' + scrubCss(rawVal), 160)); }",
    '        }',
    '        if (r.cssRules) walk(r.cssRules);',
    '      }',
    '    };',
    '    walk(rules);',
    '  }',
    '  const vars = [...varMap.values()];',
    "  const loaded = [...(document.fonts || [])].filter((f) => f.status === 'loaded').map((f) => clean(String(f.family || '').replace(/[\"']/g, '') + ' ' + f.weight + (f.style !== 'normal' ? ' ' + f.style : ''), 80));",
    "  const themeEl = document.querySelector('meta[name=\"theme-color\"]');",
    '  const sy = window.scrollY || 0;',
    '  const bsRects = [], bsXs = new Set();',
    "  for (const el of document.querySelectorAll('canvas, video, iframe')) {",
    '    const cs = getComputedStyle(el);',
    "    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) continue;",
    '    const r = el.getBoundingClientRect();',
    '    const x0 = Math.max(0, Math.min(vw, r.left)), x1 = Math.max(0, Math.min(vw, r.right));',
    '    const y0 = Math.max(0, Math.min(vh, r.top + sy)), y1 = Math.max(0, Math.min(vh, r.bottom + sy));',
    '    if (x1 > x0 && y1 > y0) { bsRects.push([x0, y0, x1, y1]); bsXs.add(x0); bsXs.add(x1); }',
    '  }',
    '  let covered = 0;',
    '  const sx = [...bsXs].sort((a, b) => a - b);',
    '  for (let i = 0; i < sx.length - 1; i++) {',
    '    const x0 = sx[i], x1 = sx[i + 1]; if (x1 <= x0) continue;',
    '    const ys = []; for (const b of bsRects) if (b[0] <= x0 && b[2] >= x1) ys.push([b[1], b[3]]);',
    '    if (!ys.length) continue; ys.sort((a, b) => a[0] - b[0]);',
    '    let cy = 0, s0 = ys[0][0], e0 = ys[0][1];',
    '    for (let j = 1; j < ys.length; j++) { if (ys[j][0] <= e0) e0 = Math.max(e0, ys[j][1]); else { cy += e0 - s0; s0 = ys[j][0]; e0 = ys[j][1]; } }',
    '    covered += (x1 - x0) * (cy + e0 - s0);',
    '  }',
    '  const blindSpotPct = Math.min(100, Math.round((covered / (vw * vh)) * 100));',
    '  const bodyBg = document.body ? normColor(getComputedStyle(document.body).backgroundColor) : null;',
    '  const bodyColor = document.body ? normColor(getComputedStyle(document.body).color) : null;',
    '  const htmlBg = document.documentElement ? normColor(getComputedStyle(document.documentElement).backgroundColor) : null;',
    "  const safeUrl = (() => { try { const u = new URL(location.href); return clean(u.origin + u.pathname, 300); } catch { return clean(String(location.href || '').split(/[?#]/)[0], 300); } })();",
    '  return JSON.stringify({',
    '    title: clean(document.title, 160), url: safeUrl, viewport: vw,',
    '    height: Math.round((document.documentElement && document.documentElement.scrollHeight) || 0),',
    '    themeColor: themeEl && themeEl.content ? clean(themeEl.content, 40) : null,',
    "    colorScheme: clean((document.documentElement && getComputedStyle(document.documentElement).colorScheme) || 'normal', 40),",
    '    page: { background: bodyBg || htmlBg, textChars }, bodyColor,',
    '    fontsLoaded: [...new Set(loaded.filter(Boolean))].slice(0, 30), fontFaces: [...faces].filter(Boolean).slice(0, 30),',
    '    fontFamilies: top(fams, 12), type: top(type, 18), ink: top(ink, 10), fill: top(fill, 12),',
    "    distinctNonGrayColors: (() => { const s = new Set(); for (const k of [...ink.keys(), ...fill.keys()]) { const m = /^#([0-9a-f]{6})/i.exec(k); if (!m) continue; const h = m[1].toLowerCase(); const rr = parseInt(h.slice(0,2),16), gg = parseInt(h.slice(2,4),16), bb = parseInt(h.slice(4,6),16); if (Math.max(rr,gg,bb) - Math.min(rr,gg,bb) > 12) s.add('#' + h); } return s.size; })(),",
    '    headings, smallTouchTargets, lines: top(line, 8), radius: top(radius, 10), shadow: top(shadow, 8),',
    '    gradients: top(grads, 6), filters: top(filters, 6), spacing: top(space, 16), maxWidths: top(widths, 6),',
    '    transitions: top(trans, 10), animations: top(anim, 8), keyframes, unusedKeyframes: [...unusedSet], vars,',
    '    blindSpotPct, blindSpotWarning: blindSpotPct >= ' + BLIND_SPOT_THRESHOLD_PCT + ',',
    "    media: { img: (document.images && document.images.length) || document.querySelectorAll('img').length, svg: document.querySelectorAll('svg').length, video: document.querySelectorAll('video').length, canvas: document.querySelectorAll('canvas').length, iframe: document.querySelectorAll('iframe').length },",
    '    hovers: [],',
    '  });',
  ];
}

/** Self-contained browser evaluation IIFE returning a JSON-encoded SiteDigest. */
export function buildDigestBrowserScript(): string {
  return ['(() => {', ...digestHelpersChunk(), ...digestElementWalkChunk(), ...digestSheetsAndReturnChunk(), '})()'].join('\n');
}

/**
 * Read-only consent overlay hider: locally hides fixed/sticky/dialog cookie or
 * GDPR banners with CSS for cleaner captures without ever clicking buttons or
 * mutating tracking consent in the user's browser.
 */
export function buildConsentDismissScript(): string {
  return [
    '(() => {',
    '  const attrCue = /cookie|consent|gdpr|rgpd|onetrust|cookiebot|didomi|quantcast|cmp-banner|privacy-banner|privacy-notice/i;',
    '  const textCue = /cookie|consent|gdpr|rgpd|datenschutz|confidentialit|accept all|manage cookies|cookie preferences|privacy choices|privacy settings/i;',
    "  const banners = [...document.querySelectorAll('body *')].filter((el) => {",
    '    const cs = getComputedStyle(el);',
    "    if (cs.display === 'none' || cs.visibility === 'hidden') return false;",
    "    const role = el.getAttribute('role') || '';",
    "    const isDialog = role === 'dialog' || role === 'alertdialog' || el.getAttribute('aria-modal') === 'true';",
    "    const overlay = cs.position === 'fixed' || cs.position === 'sticky' || isDialog;",
    '    if (!overlay) return false;',
    '    const r = el.getBoundingClientRect();',
    '    if (r.width < 120 || r.height < 36 || r.height >= window.innerHeight * 0.85) return false;',
    "    const hint = (el.id || '') + ' ' + (typeof el.className === 'string' ? el.className : '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('data-testid') || '');",
    '    if (attrCue.test(hint)) return true;',
    "    const tag = (el.tagName || '').toLowerCase();",
    "    if (tag === 'header' || tag === 'nav' || tag === 'footer') return false;",
    "    const isBottomBanner = cs.position === 'fixed' && r.top > 60;",
    "    return (isDialog || isBottomBanner) && textCue.test((el.textContent || '').slice(0, 800));",
    '  });',
    "  for (const el of banners) el.style.setProperty('display', 'none', 'important');",
    "  return banners.length ? 'hid consent overlay' : '';",
    '})()',
  ].join('\n');
}

/** Tag up to 4 visible above-the-fold interactive targets (2 filled, 2 unfilled) for rest/hover capture. */
export function buildSelectHoverTargetsScript(): string {
  return [
    '(() => {',
    "  window.scrollTo({ top: 0, left: 0, behavior: 'instant' });",
    '  const seen = new Set(), out = [];',
    '  const vw = window.innerWidth || 1440, vh = window.innerHeight || 900;',
    "  const vis = (el) => { const r = el.getBoundingClientRect(), cs = getComputedStyle(el); return r.width > 16 && r.height > 12 && r.width < 600 && r.left >= 0 && r.right <= vw && r.top >= 0 && r.bottom <= vh && cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0; };",
    "  const filled = (el) => { const cs = getComputedStyle(el); return !/rgba\\(0,\\s*0,\\s*0,\\s*0\\)|transparent/.test(cs.backgroundColor || '') || parseFloat(cs.borderTopWidth) > 0; };",
    "  const all = [...document.querySelectorAll('a[href], button')].filter(vis);",
    '  const pick = (list, limit) => {',
    '    let left = limit;',
    '    for (const el of list) {',
    '      if (out.length >= 4 || left <= 0) break;',
    "      const label = String(el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 36);",
    '      if (!label || seen.has(label)) continue;',
    '      seen.add(label); left--;',
    '      const idx = out.length + 1;',
    "      el.setAttribute('data-gstack-measure-hover', String(idx));",
    '      const r = el.getBoundingClientRect(), cs = getComputedStyle(el);',
    "      const trans = !cs.transitionDuration || cs.transitionDuration === '0s' ? 'no transition' : String(cs.transitionProperty || '').slice(0, 50) + ' ' + cs.transitionDuration.split(',')[0].trim() + ' ' + String(cs.transitionTimingFunction || '').split(/,(?![^(]*\\))/)[0].trim();",
    '      out.push({ index: idx, tag: el.tagName.toLowerCase(), label, transition: trans, rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } });',
    '    }',
    '  };',
    '  pick(all.filter(filled), 2);',
    '  pick(all.filter((el) => !filled(el)), 2);',
    '  return JSON.stringify(out);',
    '})()',
  ].join('\n');
}

/** Read the visual style snapshot for a tagged hover target. */
export function buildReadHoverStateScript(index: number): string {
  const sel = '[data-gstack-measure-hover="' + index + '"]';
  return [
    '(() => {',
    '  const el = document.querySelector(' + JSON.stringify(sel) + ');',
    "  if (!el) return 'null';",
    '  const cs = getComputedStyle(el);',
    '  return JSON.stringify({',
    "    color: cs.color || '',",
    "    backgroundColor: cs.backgroundColor || '',",
    "    borderColor: cs.borderTopColor || '',",
    "    boxShadow: cs.boxShadow || 'none',",
    "    transform: cs.transform || 'none',",
    "    opacity: cs.opacity || '1',",
    "    outlineColor: cs.outlineColor || '',",
    "    textDecoration: cs.textDecorationLine || cs.textDecoration || 'none',",
    '  });',
    '})()',
  ].join('\n');
}

/** Remove temporary data-gstack-measure-hover attributes from the DOM. */
export function buildCleanupHoverTagsScript(): string {
  return "(() => { for (const el of document.querySelectorAll('[data-gstack-measure-hover]')) el.removeAttribute('data-gstack-measure-hover'); return 'ok'; })()";
}

export const MEASURE_SENTINEL = 'GSTACK_MEASURE_OK';
export const DESKTOP_W = 1440;
export const DESKTOP_H = 900;
export const MOBILE_W = 390;
export const MOBILE_H = 844;
export const MAX_DESKTOP_SLICES = 8;
export const MAX_MOBILE_SLICES = 2;

export function clampSettleMs(raw: number | undefined, fallback: number): number {
  const v = raw ?? fallback;
  if (!Number.isFinite(v)) return fallback;
  return Math.max(0, Math.min(3000, Math.round(v)));
}

/** Unwrap `(() => { ... })()` into a direct arrow function so Aside passes a real JS function (CSP-safe). */
function asEvaluateFn(iife: string): string {
  const trimmed = iife.trim();
  if (trimmed.startsWith('(') && trimmed.endsWith(')()')) return trimmed.slice(1, -3);
  return '() => (' + trimmed + ')';
}

function buildAsideHelpers(url: string): string[] {
  const urlLit = JSON.stringify(url);
  return [
    'const sleep = (ms) => new Promise((r) => setTimeout(r, ms));',
    'const emitArtifact = (name, raw) => { const b = Buffer.from(raw); console.log("MEASURE_ARTIFACT " + name + " " + b.length + " " + b.toString("base64")); };',
    'const assertSameOrigin = (reqUrl, gotUrl) => {',
    '  const a = new URL(reqUrl), b = new URL(gotUrl);',
    "  const nh = (h) => h.toLowerCase().replace(/^www\\./, '');",
    '  if (a.protocol !== b.protocol || a.port !== b.port || nh(a.hostname) !== nh(b.hostname)) {',
    '    console.log("MEASURE_ORIGIN_REDIRECT " + Buffer.from(a.origin + " -> " + b.origin, "utf8").toString("base64"));',
    '    throw new Error("Redirected across origins: " + a.origin + " -> " + b.origin);',
    '  }',
    '};',
    'const captureSlices = async (pg, prefix, vpH, maxSlices) => {',
    '  const rawH = await pg.evaluate((fallback) => Math.max(document.documentElement.scrollHeight || 0, document.body ? document.body.scrollHeight : 0, window.innerHeight || fallback), vpH);',
    '  const pageH = Math.max(vpH, Math.min(32000, Number(rawH) || vpH));',
    '  const count = Math.min(maxSlices, Math.max(1, Math.ceil(pageH / vpH)));',
    '  for (let i = 0; i < count; i++) {',
    "    await pg.evaluate((y) => window.scrollTo({ top: y, left: 0, behavior: 'instant' }), i * vpH);",
    '    assertSameOrigin(' + urlLit + ', pg.url());',
    '    const shot = await pg.screenshot({ type: "png" });',
    '    assertSameOrigin(' + urlLit + ', pg.url());',
    '    emitArtifact(prefix + "-" + (i + 1), shot);',
    '  }',
    "  await pg.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: 'instant' })).catch(() => {});",
    '};',
  ];
}

export interface AsideMeasureScriptOptions {
  dismissConsent?: boolean;
  mobile?: boolean;
  hover?: boolean;
  settleMs?: number;
}

/** Build the single self-contained `aside repl` script for site measurement. */
export function buildAsideMeasureScript(url: string, opts: AsideMeasureScriptOptions = {}): string {
  const settle = clampSettleMs(opts.settleMs, 1200);
  const dismiss = opts.dismissConsent !== false;
  const doHover = opts.hover !== false;
  const doMobile = opts.mobile !== false;
  const urlLit = JSON.stringify(url);
  const body: string[] = [
    '  pg = await openTab("about:blank");',
    '  await pg._sendToTarget("Emulation.setDeviceMetricsOverride", { width: ' + DESKTOP_W + ', height: ' + DESKTOP_H + ', deviceScaleFactor: 1, mobile: false });',
    '  await pg.goto(' + urlLit + ', { waitUntil: "load", timeout: 30000 });',
    '  assertSameOrigin(' + urlLit + ', pg.url());',
    '  await pg.evaluate(() => document.fonts ? document.fonts.ready.catch(() => {}) : null); await sleep(' + settle + ');',
    '  assertSameOrigin(' + urlLit + ', pg.url());',
  ];
  if (dismiss) {
    body.push('  { const c = await pg.evaluate(' + asEvaluateFn(buildConsentDismissScript()) + '); if (c) { console.log("MEASURE_CONSENT " + Buffer.from(String(c), "utf8").toString("base64")); await sleep(200); } }');
    body.push('  assertSameOrigin(' + urlLit + ', pg.url());');
  }
  body.push('  await captureSlices(pg, "desktop", ' + DESKTOP_H + ', ' + MAX_DESKTOP_SLICES + ');');
  if (doHover) {
    body.push([
      '  {',
      '    assertSameOrigin(' + urlLit + ', pg.url());',
      '    const rawTargets = await pg.evaluate(' + asEvaluateFn(buildSelectHoverTargetsScript()) + ');',
      '    const targets = JSON.parse(rawTargets || "[]").slice(0, 4);',
      '    const hoverMeta = [];',
      '    const readStyle = (idx) => { const el = document.querySelector(\'[data-gstack-measure-hover="\' + idx + \'"]\'); if (!el) return "null"; const cs = getComputedStyle(el); return JSON.stringify({ color: cs.color || "", backgroundColor: cs.backgroundColor || "", borderColor: cs.borderTopColor || "", boxShadow: cs.boxShadow || "none", transform: cs.transform || "none", opacity: cs.opacity || "1", outlineColor: cs.outlineColor || "", textDecoration: cs.textDecorationLine || cs.textDecoration || "none" }); };',
      '    for (let i = 0; i < targets.length; i++) {',
      '      const t = targets[i]; const ord = i + 1;',
      '      if (!t || !Number.isInteger(t.index) || t.index < 1 || t.index > 4 || !t.rect) continue;',
      '      try {',
      '        assertSameOrigin(' + urlLit + ', pg.url());',
      '        const pad = 24; const cx = Math.max(0, t.rect.x - pad), cy = Math.max(0, t.rect.y - pad);',
      '        const clip = { x: cx, y: cy, width: Math.max(1, Math.min(' + DESKTOP_W + ' - cx, t.rect.w + pad * 2)), height: Math.max(1, Math.min(' + DESKTOP_H + ' - cy, t.rect.h + pad * 2)) };',
      '        await pg._sendToTarget("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 }); await sleep(250);',
      '        const restStyles = JSON.parse(await pg.evaluate(readStyle, t.index));',
      '        emitArtifact("hover-" + ord + "-rest", await pg.screenshot({ type: "png", clip }));',
      '        await pg._sendToTarget("Input.dispatchMouseEvent", { type: "mouseMoved", x: t.rect.x + t.rect.w / 2, y: t.rect.y + t.rect.h / 2 }); await sleep(450);',
      '        assertSameOrigin(' + urlLit + ', pg.url());',
      '        const hoverStyles = JSON.parse(await pg.evaluate(readStyle, t.index));',
      '        emitArtifact("hover-" + ord + "-hover", await pg.screenshot({ type: "png", clip }));',
      '        hoverMeta.push({ ...t, index: ord, restStyles, hoverStyles });',
      '      } catch (e) {',
      '        if (String(e && e.message || e).includes("Redirected across origins")) throw e;',
      '        console.log("MEASURE_HOVER_ERR " + Buffer.from("hover #" + ord + ": " + String(e && e.message || e), "utf8").toString("base64"));',
      '      }',
      '    }',
      '    await pg._sendToTarget("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 }).catch(() => {});',
      '    await pg.evaluate(' + asEvaluateFn(buildCleanupHoverTagsScript()) + ');',
      '    console.log("MEASURE_HOVER_META " + Buffer.from(JSON.stringify(hoverMeta), "utf8").toString("base64"));',
      '  }',
    ].join('\n'));
  }
  body.push('  assertSameOrigin(' + urlLit + ', pg.url());');
  body.push('  { const dj = await pg.evaluate(' + asEvaluateFn(buildDigestBrowserScript()) + '); console.log("MEASURE_DIGEST " + Buffer.from(String(dj), "utf8").toString("base64")); }');
  if (doMobile) {
    body.push('  await pg._sendToTarget("Emulation.setDeviceMetricsOverride", { width: ' + MOBILE_W + ', height: ' + MOBILE_H + ', deviceScaleFactor: 2, mobile: true });');
    body.push('  await pg.goto(' + urlLit + ', { waitUntil: "load", timeout: 30000 });');
    body.push('  assertSameOrigin(' + urlLit + ', pg.url());');
    body.push('  await pg.evaluate(() => document.fonts ? document.fonts.ready.catch(() => {}) : null); await sleep(' + Math.min(settle, 1000) + ');');
    body.push('  assertSameOrigin(' + urlLit + ', pg.url());');
    if (dismiss) {
      body.push('  { const c = await pg.evaluate(' + asEvaluateFn(buildConsentDismissScript()) + '); if (c) await sleep(150); }');
      body.push('  assertSameOrigin(' + urlLit + ', pg.url());');
    }
    body.push('  await captureSlices(pg, "phone", ' + MOBILE_H + ', ' + MAX_MOBILE_SLICES + ');');
  }
  body.push('  assertSameOrigin(' + urlLit + ', pg.url());');
  body.push('  console.log(' + JSON.stringify(MEASURE_SENTINEL) + ');');
  return [
    ...buildAsideHelpers(url),
    'let pg;',
    'try {',
    ...body,
    '} finally {',
    '  if (pg) {',
    '    await pg._sendToTarget("Emulation.clearDeviceMetricsOverride", {}).catch(() => {});',
    '    await closeTab(pg).catch(() => {});',
    '  }',
    '}',
  ].join('\n');
}
