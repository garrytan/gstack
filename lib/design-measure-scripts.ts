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
    "    if (cs.backgroundImage && cs.backgroundImage.includes('gradient')) add(grads, clean(cs.backgroundImage, 160), 1);",
    "    for (const s of ['Top', 'Right', 'Bottom', 'Left']) {",
    "      const bc = normColor(cs['border' + s + 'Color']);",
    "      if (parseFloat(cs['border' + s + 'Width']) > 0 && cs['border' + s + 'Style'] !== 'none' && bc) add(line, parseFloat(cs['border' + s + 'Width']) + 'px ' + bc, 1);",
    '    }',
    "    if (cs.borderTopLeftRadius && cs.borderTopLeftRadius !== '0px') add(radius, clean(cs.borderRadius, 60), 1, tag);",
    "    if (cs.boxShadow && cs.boxShadow !== 'none') add(shadow, clean(cs.boxShadow, 120), 1, tag);",
    "    if (cs.filter && cs.filter !== 'none') add(filters, 'filter: ' + clean(cs.filter, 100), 1);",
    "    if (cs.backdropFilter && cs.backdropFilter !== 'none') add(filters, 'backdrop-filter: ' + clean(cs.backdropFilter, 100), 1);",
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
    '  const faces = new Set(), vars = [], keyframes = [], unusedSet = new Set();',
    '  for (const sheet of document.styleSheets || []) {',
    '    let rules; try { rules = sheet.cssRules; } catch { continue; }',
    '    const walk = (list) => {',
    '      for (const r of list || []) {',
    '        if (r.type === 5) {',
    "          const srcMatch = String(r.style.getPropertyValue('src') || '').match(/url\\(([^)]+)\\)/);",
    "          const file = srcMatch ? srcMatch[1].replace(/[\"']/g, '').split('/').pop() : '';",
    "          faces.add(clean(r.style.getPropertyValue('font-family') + ' ' + (r.style.getPropertyValue('font-weight') || '') + ' ' + file, 120));",
    '        } else if (r.type === 7) {',
    '          if (usedAnims.has(r.name)) { if (keyframes.length < 20) keyframes.push(clean(r.cssText, 300)); }',
    '          else if (unusedSet.size < 30) unusedSet.add(clean(r.name, 80));',
    '        } else if (r.selectorText && /^(:root|html|body)$/.test(String(r.selectorText).trim())) {',
    "          for (const p of r.style) if (p.startsWith('--') && vars.length < 120) vars.push(clean(p + ': ' + r.style.getPropertyValue(p).trim(), 160));",
    '        }',
    '        if (r.cssRules) walk(r.cssRules);',
    '      }',
    '    };',
    '    walk(rules);',
    '  }',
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
    '  const htmlBg = document.documentElement ? normColor(getComputedStyle(document.documentElement).backgroundColor) : null;',
    "  const safeUrl = (() => { try { const u = new URL(location.href); return clean(u.origin + u.pathname, 300); } catch { return clean(String(location.href || '').split(/[?#]/)[0], 300); } })();",
    '  return JSON.stringify({',
    '    title: clean(document.title, 160), url: safeUrl, viewport: vw,',
    '    height: Math.round((document.documentElement && document.documentElement.scrollHeight) || 0),',
    '    themeColor: themeEl && themeEl.content ? clean(themeEl.content, 40) : null,',
    "    colorScheme: clean((document.documentElement && getComputedStyle(document.documentElement).colorScheme) || 'normal', 40),",
    '    page: { background: bodyBg || htmlBg, textChars },',
    '    fontsLoaded: [...new Set(loaded.filter(Boolean))].slice(0, 30), fontFaces: [...faces].filter(Boolean).slice(0, 30),',
    '    fontFamilies: top(fams, 12), type: top(type, 18), ink: top(ink, 10), fill: top(fill, 12),',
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
    '  const containerCue = /cookie|consent|gdpr|rgpd|privacy|datenschutz|confidentialit|onetrust|cookiebot|didomi|quantcast|cmp-banner/i;',
    "  const banners = [...document.querySelectorAll('body *')].filter((el) => {",
    '    const cs = getComputedStyle(el);',
    "    if (cs.display === 'none' || cs.visibility === 'hidden') return false;",
    "    const role = el.getAttribute('role') || '';",
    "    const overlay = cs.position === 'fixed' || cs.position === 'sticky' || role === 'dialog' || role === 'alertdialog';",
    '    if (!overlay) return false;',
    '    const r = el.getBoundingClientRect();',
    '    if (r.width < 120 || r.height < 36 || r.height >= window.innerHeight * 0.85) return false;',
    "    const hint = (el.id || '') + ' ' + (typeof el.className === 'string' ? el.className : '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('data-testid') || '');",
    "    return containerCue.test(hint) || containerCue.test((el.textContent || '').slice(0, 800));",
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
    '  window.scrollTo(0, 0);',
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
