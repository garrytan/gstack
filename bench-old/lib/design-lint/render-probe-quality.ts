/**
 * The render tier's in-page measurements of quality at 1440: heading rhythm,
 * cramped boxes, over-long prose lines, weak field edges, text that strains,
 * the weight count and the lonely grid item. Same rules as render-probe.ts:
 * each function is serialised into the page and may touch nothing outside its
 * arguments.
 *
 * Ported from Nutlope/hallmark's sloplint-render.mjs observeQuality (MIT, see
 * NOTICE.md): gates 71, 72, 25, 40 (field edges), 75, F19, F20.
 */
import type { RevealDecl } from './outranked';
import type { ControlRecord, PageSnapshot } from './redesign-extract';
import type { ProbeFinding, Probes } from './render-probe';

// sloplint-render observeQuality: the quality checks in one eval
export function glQuality(P: Probes): ProbeFinding[] {
  const { vis } = P.H;
  const quiet = (el: Element) => !!el.closest('script, style, noscript, [inert], [aria-hidden="true"], dialog:not([open])') || !!(el.parentElement && el.parentElement.closest('svg'));
  const all = Array.from(document.body.querySelectorAll('*')).filter((el) => !quiet(el) && vis(el));
  return [...P.rhythm(P, all), ...P.padding(P, all), ...P.prose(P, all), ...P.fields(P, all), ...P.strain(P), ...P.grid(P, all), ...P.clickable(P, all), ...P.dupNames(P, all), ...P.unrevealed(P)];
}

// the reveal trap, measured: text the page's script did mark as revealed (it matches the revealing rule) and that still computes hidden
export function glUnrevealed(P: Probes): ProbeFinding[] {
  const decls: RevealDecl[] = [], css: string[] = [];
  const walk = (rules: CSSRuleList, layered = false) => {
    for (const rule of Array.from(rules)) {
      if (rule instanceof CSSStyleRule) for (const prop of ['opacity', 'visibility']) {
        const value = rule.style.getPropertyValue(prop);
        if (!value) continue;
        decls.push({ selector: rule.selectorText, prop, shown: prop === 'opacity' ? parseFloat(value) !== 0 : !/hidden|collapse/.test(value), important: !!rule.style.getPropertyPriority(prop), layered, sheet: 'page' });
        css.push(prop + ': ' + value);
      }
      else if ((rule instanceof CSSMediaRule && matchMedia(rule.conditionText).matches) || rule instanceof CSSSupportsRule || rule instanceof CSSLayerBlockRule) walk(rule.cssRules, layered || rule instanceof CSSLayerBlockRule);
    }
  };
  for (const s of document.styleSheets) { try { walk(s.cssRules); } catch { /* another origin's sheet cannot be read */ } }
  const out: ProbeFinding[] = [];
  for (const t of P.outranked(decls)) {
    const prop = decls[t.hide].prop;
    const el = Array.from(document.querySelectorAll(t.showSelector)).find((e) => e.matches(t.hideSelector) && P.H.text(e) && (prop === 'opacity' ? parseFloat(getComputedStyle(e).opacity) === 0 : getComputedStyle(e).visibility !== 'visible'));
    if (el) out.push({ rule: 'content-hidden-at-rest', grade: 'fail', evidence: P.outrankedEvidence(t, css[t.hide]), fix: P.outrankedFix(t), at: P.H.at(el) });
  }
  return out;
}

// sloplint-render observeQuality, the crowded head (gate 71)
export function glRhythm(P: Probes, all: Element[]): ProbeFinding[] {
  const { vis, name, text, clear, at } = P.H;
  const out: ProbeFinding[] = [];
  const quiet = (el: Element) => !!el.closest('script, style, noscript, [aria-hidden="true"], dialog:not([open])') || !!(el.parentElement && el.parentElement.closest('svg'));
  const abs = (r: DOMRect) => ({ top: r.top + scrollY, bottom: r.bottom + scrollY, left: r.left, right: r.right });
  const boxes: Array<{ el: Element; top: number; bottom: number; left: number; right: number }> = [];
  for (const el of all) {
    const media = /^(IMG|svg|CANVAS|VIDEO|PICTURE|IFRAME|INPUT|BUTTON|SELECT|TEXTAREA)$/.test(el.tagName) || el.hasAttribute('data-slot');
    if (!media && !Array.from(el.childNodes).some((n) => n.nodeType === 3 && (n.textContent || '').trim())) continue;
    boxes.push({ el, ...abs(el.getBoundingClientRect()) });
  }
  const overlapX = (a: { left: number; right: number }, b: { left: number; right: number }) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 8;
  const crowded: Array<{ text: string; el: Element }> = [];
  for (const h of document.querySelectorAll('h2, h3, h4')) {
    if (!vis(h) || quiet(h) || h.closest('nav, footer, table, [data-slot]')) continue;
    let small = false;
    for (let p = h.parentElement; p && p !== document.body; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (!clear(cs.backgroundColor) || parseFloat(cs.borderTopWidth) > 0 || cs.boxShadow !== 'none') { small = p.getBoundingClientRect().height < 200; break; }
    }
    if (small) continue;
    const hb = abs(h.getBoundingClientRect());
    let above: typeof boxes[number] | null = null, below: typeof boxes[number] | null = null;
    for (const b of boxes) {
      if (h.contains(b.el) || b.el.contains(h) || !overlapX(b, hb)) continue;
      if (b.bottom <= hb.top + 1 && (!above || b.bottom > above.bottom)) above = b;
      if (b.top >= hb.bottom - 1 && (!below || b.top < below.top)) below = b;
    }
    if (!above || !below) continue;
    const up = hb.top - above.bottom, down = below.top - hb.bottom;
    if (down < 6 || down > 160) continue;
    if (up < 0.75 * down && down - up >= 12) crowded.push({ text: name(h) + ' "' + text(h).slice(0, 18) + '" ' + Math.round(up) + 'px over, ' + Math.round(down) + 'px under', el: h });
  }
  if (crowded.length >= 2) out.push({ rule: 'heading-rhythm', grade: 'fail', evidence: 'heads nearer what precedes them than what they head: ' + crowded.slice(0, 2).map((c) => c.text).join('; '), at: at(crowded[0].el) });
  return out;
}

// sloplint-render observeQuality, the cramped box (gate 72)
export function glPadding(P: Probes, all: Element[]): ProbeFinding[] {
  const { vis, name, clear, at } = P.H;
  const out: ProbeFinding[] = [];
  const tight: Array<{ text: string; el: Element }> = [];
  for (const el of all) {
    if (tight.length >= 3) break;
    if (/^(SECTION|MAIN|HEADER|FOOTER|NAV|ARTICLE|INPUT|TEXTAREA|SELECT|svg|IMG|TABLE|THEAD|TBODY|TR|TD|TH|PRE|CODE|IFRAME|VIDEO|CANVAS|DIALOG)$/.test(el.tagName) || el.closest('[data-slot], table')) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 100 || r.height <= 30 || r.width > innerWidth * 0.9) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'inline') continue;
    if (/auto|scroll/.test(cs.overflowX + cs.overflowY)) continue;
    const bw = [cs.borderTopWidth, cs.borderRightWidth, cs.borderBottomWidth, cs.borderLeftWidth].map((v) => parseFloat(v) || 0);
    const bc = [cs.borderTopColor, cs.borderRightColor, cs.borderBottomColor, cs.borderLeftColor];
    const inked = (k: number) => bw[k] >= 1 && !clear(bc[k]);
    let under = 'rgb(255, 255, 255)';
    for (let p = el.parentElement; p; p = p.parentElement) { const c = getComputedStyle(p).backgroundColor; if (!clear(c)) { under = c; break; } }
    const filled = !clear(cs.backgroundColor) && cs.backgroundColor !== under;
    if (!filled && !(inked(1) && inked(3))) continue;
    let L = Infinity, T = Infinity, Rr = -Infinity, B = -Infinity, fs = parseFloat(cs.fontSize) || 16;
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let t = walk.nextNode(); t; t = walk.nextNode()) {
      const host = t.parentElement;
      if (!(t.textContent || '').trim() || !host || host.closest('svg') || !vis(host)) continue;
      let nested = false;
      for (let p: Element | null = host; p && p !== el; p = p.parentElement) {
        const ps = getComputedStyle(p);
        if (/absolute|fixed/.test(ps.position) || (!clear(ps.backgroundColor) && ps.backgroundColor !== cs.backgroundColor) || (parseFloat(ps.borderTopWidth) >= 1 && parseFloat(ps.borderLeftWidth) >= 1)) { nested = true; break; }
      }
      if (nested) continue;
      const rg = document.createRange(); rg.selectNodeContents(t);
      const hf = parseFloat(getComputedStyle(host).fontSize) || 16; const trim = hf >= 40 ? 0.2 * hf : 0;
      for (const q of rg.getClientRects()) { if (!q.width || !q.height) continue; L = Math.min(L, q.left); T = Math.min(T, q.top + trim); Rr = Math.max(Rr, q.right); B = Math.max(B, q.bottom - trim); fs = hf; }
    }
    if (L === Infinity) continue;
    const side = Math.max(8, Math.min(0.5 * fs, 24)) - 0.5, end = Math.max(4, Math.min(0.3 * fs, 12)) - 0.5;
    const inset: Array<[string, number, number]> = [['left', L - (r.left + bw[3]), side], ['right', r.right - bw[1] - Rr, side], ['top', T - (r.top + bw[0]), end], ['bottom', r.bottom - bw[2] - B, end]];
    const short = inset.filter(([, v, min]) => v < min);
    if (short.length) tight.push({ text: name(el) + ' ' + short.map(([k, v]) => k + ' ' + Math.round(v) + 'px').join(', '), el });
  }
  if (tight.length) out.push({ rule: 'cramped-padding', grade: 'fail', evidence: 'text crowds the edge of its box: ' + tight.map((t) => t.text).join('; '), fix: 'pad the box: max(8px, 0.5em) at the sides, max(4px, 0.3em) above and below', at: at(tight[0].el) });
  return out;
}

// sloplint-render observeQuality, running prose set too wide (gate 25)
export function glProse(P: Probes, all: Element[]): ProbeFinding[] {
  const { name, text, at } = P.H;
  const out: ProbeFinding[] = [];
  const long: Array<{ text: string; el: Element }> = [];
  for (const el of all) {
    if (long.length >= 2 || el.tagName !== 'P' || el.closest('nav, footer, table, figure, [data-slot]')) continue;
    const t = text(el);
    if (t.length < 240) continue;
    const cs = getComputedStyle(el);
    const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.4;
    let cols = 1;
    for (let q: Element | null = el; q && q !== document.body && cols === 1; q = q.parentElement) { const qc = getComputedStyle(q); if (qc.columnCount !== 'auto' || qc.columnWidth !== 'auto') cols = Math.max(1, Math.round(q.getBoundingClientRect().width / Math.max(1, (el.getClientRects()[0] && el.getClientRects()[0].width) || q.getBoundingClientRect().width))); }
    const lines = Math.round(el.getBoundingClientRect().height / lh) * cols;
    if (lines >= 3 && t.length / lines > 88) long.push({ text: name(el) + ' about ' + Math.round(t.length / lines) + ' characters a line', el });
  }
  if (long.length) out.push({ rule: 'line-length', grade: 'fail', evidence: 'running prose set too wide: ' + long.map((l) => l.text).join(', '), fix: 'cap the measure at 45 to 75ch', at: at(long[0].el) });
  return out;
}

// sloplint-render observeQuality, a field's edge under 3:1 (gate 40)
export function glFields(P: Probes, all: Element[]): ProbeFinding[] {
  const { name, rgb, ratio, over, bgOf, at } = P.H;
  const out: ProbeFinding[] = [];
  const weak: Array<{ text: string; el: Element }> = [];
  const fields = all.filter((el) => /^(TEXTAREA|SELECT)$/.test(el.tagName) || (el.tagName === 'INPUT' && /^(text|email|search|tel|url|password|number|date|time)$/.test((el as HTMLInputElement).type)));
  for (const f of fields) {
    const fh = f.getBoundingClientRect().height;
    const around = bgOf(f.parentElement);
    let best = ratio(over(rgb(getComputedStyle(f).backgroundColor), around), around);
    for (let n: Element | null = f, d = 0; n && d < 3 && n.getBoundingClientRect().height <= fh + 48; n = n.parentElement, d++) {
      const cs = getComputedStyle(n); const back = d ? bgOf(n.parentElement) : around;
      const sides: Array<[string, string, string]> = [[cs.borderTopWidth, cs.borderTopStyle, cs.borderTopColor], [cs.borderRightWidth, cs.borderRightStyle, cs.borderRightColor], [cs.borderBottomWidth, cs.borderBottomStyle, cs.borderBottomColor], [cs.borderLeftWidth, cs.borderLeftStyle, cs.borderLeftColor]];
      for (const [w, s, c] of sides) if (parseFloat(w) >= 1 && s !== 'none') best = Math.max(best, ratio(over(rgb(c), back), back));
      for (const m of (cs.boxShadow || '').matchAll(/((?:rgba?|oklch|oklab|color)\([^)]*\)|#[0-9a-f]{3,8})\s+(-?[\d.]+)px\s+(-?[\d.]+)px\s+([\d.]+)px\s+(-?[\d.]+)px/gi)) if (+m[4] === 0 && (+m[5] >= 1 || Math.abs(+m[3]) >= 1)) best = Math.max(best, ratio(over(rgb(m[1]), back), back));
    }
    if (best < 2.95) weak.push({ text: name(f) + ' ' + best.toFixed(2) + ':1', el: f });
  }
  if (weak.length) out.push({ rule: 'low-contrast', grade: 'fail', evidence: 'a field\'s edge is under 3:1 against what surrounds it: ' + weak.slice(0, 3).map((w) => w.text).join(', '), fix: 'draw the field in the muted token, or fill it a step off the surface it sits on', at: at(weak[0].el) });
  return out;
}

// sloplint-render observeQuality, text that strains and the weight count (gates 75 and F19)
export function glStrain(P: Probes): ProbeFinding[] {
  const { vis, name, at } = P.H;
  const out: ProbeFinding[] = [];
  const quiet = (el: Element) => !!el.closest('script, style, noscript, [aria-hidden="true"], dialog:not([open])') || !!(el.parentElement && el.parentElement.closest('svg'));
  const weights = new Map<number, number>();
  const strained: Array<{ el: Element; why: string }> = [];
  const tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let t = tw.nextNode(); t; t = tw.nextNode()) {
    const host = t.parentElement; const txt = (t.textContent || '').trim();
    if (!txt || !host || quiet(host) || host.closest('svg') || !vis(host)) continue;
    const hs = getComputedStyle(host);
    const w = Math.round((parseFloat(hs.fontWeight) || 400) / 100) * 100;
    weights.set(w, (weights.get(w) || 0) + txt.length);
    if (strained.length >= 4 || txt.length < 3 || host.closest('sup, sub, [data-slot], figure svg') || strained.some((x) => x.el === host)) continue;
    const size = parseFloat(hs.fontSize) || 16;
    const prose = !!host.closest('p, li, dd, blockquote') && txt.length > 60 && size < 28;
    const lh = parseFloat(hs.lineHeight);
    if (size < 11 || (prose && size < 12)) strained.push({ el: host, why: name(host) + ' at ' + Math.round(size * 10) / 10 + 'px' });
    else if (prose && lh && lh / size < 1.3 && host.getBoundingClientRect().height > lh * 2.2) strained.push({ el: host, why: name(host) + ' leaded ' + (lh / size).toFixed(2) });
  }
  if (strained.length) out.push({ rule: 'tiny-text', grade: 'fail', evidence: 'text that strains the eye: ' + strained.map((x) => x.why).join(', '), fix: 'running text 12px or more (16px for body), functional text 11px or more, multi-line prose leaded 1.3 or more', at: at(strained[0].el) });
  const used = Array.from(weights).filter(([, n]) => n >= 30).map(([w]) => w).sort((a, b) => a - b);
  if (used.length > 3) out.push({ rule: 'font-weight-count', grade: 'warn', evidence: used.length + ' font weights in running use (' + used.join(', ') + ')', fix: 'three weights at most, display and body together, picked as extremes' });
  return out;
}

// sloplint-render observeQuality, the lonely grid item (gate F20)
export function glGrid(P: Probes, all: Element[]): ProbeFinding[] {
  const { vis, name, at } = P.H;
  const out: ProbeFinding[] = [];
  for (const g of all) {
    const cs = getComputedStyle(g);
    const grid = /grid/.test(cs.display);
    const wrap = /flex/.test(cs.display) && cs.flexWrap === 'wrap' && cs.flexDirection.startsWith('row');
    if ((!grid && !wrap) || g.closest('nav, footer, form')) continue;
    const kids = Array.from(g.children).filter((c) => vis(c) && !/absolute|fixed/.test(getComputedStyle(c).position));
    if (kids.length < 3) continue;
    const rects = kids.map((c) => c.getBoundingClientRect());
    if (grid && Math.max(...rects.map((r) => r.width)) > Math.min(...rects.map((r) => r.width)) * 1.15) continue;
    if (wrap && !kids.every((c) => c.querySelector('img, svg') || /^(IMG|svg)$/.test(c.tagName) || c.getBoundingClientRect().width >= 120)) continue;
    const rows: Array<{ top: number; n: number }> = [];
    for (const r of rects) { const row = rows.find((x) => Math.abs(x.top - r.top) < 4); if (row) row.n++; else rows.push({ top: r.top, n: 1 }); }
    rows.sort((a, b) => a.top - b.top);
    if (rows.length >= 2 && rows[rows.length - 1].n === 1 && rows[rows.length - 2].n >= 2) { out.push({ rule: 'lonely-grid-item', grade: 'warn', evidence: name(g) + ' leaves one item alone on its last row (' + rows.map((x) => x.n).join(' + ') + ')', at: at(g) }); break; }
  }
  return out;
}

// inheritance-guarded runtime probe: clickable non-control lacking interactive role or keyboard tabindex
export function glClickable(P: Probes, all: Element[]): ProbeFinding[] {
  const { name, text, at } = P.H;
  const nativeTags = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'LABEL', 'SUMMARY', 'DETAILS', 'OPTION', 'AREA']);
  const structuralTags = new Set(['BODY', 'HTML', 'MAIN', 'HEADER', 'FOOTER', 'NAV', 'ASIDE', 'SECTION', 'FORM', 'TABLE', 'THEAD', 'TBODY', 'UL', 'OL']);
  const interactiveRoles = new Set(['button', 'link', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'checkbox', 'radio', 'switch', 'option', 'combobox', 'slider', 'spinbutton', 'textbox', 'searchbox', 'treeitem', 'gridcell']);
  const rovingRoles = new Set(['tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'treeitem', 'gridcell']);
  const ancestorSel = 'a[href], button, input, select, textarea, label, summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="checkbox"], [role="radio"], [role="switch"], [role="option"], [role="combobox"], [role="slider"], [role="treeitem"], [role="gridcell"]';
  const out: ProbeFinding[] = [];
  for (const el of all) {
    if (out.length >= 10) break;
    if (nativeTags.has(el.tagName) || (el.tagName === 'A' && el.hasAttribute('href'))) continue;
    const role = (el.getAttribute('role') || '').trim().toLowerCase();
    if (role === 'presentation' || role === 'none' || el.getAttribute('aria-disabled') === 'true') continue;
    const enc = el.parentElement ? el.parentElement.closest(ancestorSel) : null;
    if (enc) continue;
    const hasClick = el.hasAttribute('onclick');
    const cs = getComputedStyle(el);
    const parentPointer = el.parentElement ? getComputedStyle(el.parentElement).cursor === 'pointer' : false;
    const directPointer = cs.cursor === 'pointer' && !parentPointer;
    if (!directPointer && !hasClick) continue;
    if (!hasClick) {
      if (structuralTags.has(el.tagName)) continue;
      if (el.querySelector('a[href], button, input, select, textarea, summary, [role="button"], [role="link"]')) continue;
      const hasContent = !!text(el) || !!el.querySelector('img, svg') || !!(el.getAttribute('aria-label') || el.getAttribute('aria-labelledby'));
      if (!hasContent) continue;
    }
    const hasRole = interactiveRoles.has(role);
    const ti = el.getAttribute('tabindex');
    const hasTab = ti !== null && ti.trim().length > 0 && (!/^-\d+$/.test(ti.trim()) || rovingRoles.has(role));
    if (hasRole && hasTab) continue;
    const missing: string[] = [];
    if (!hasRole) missing.push('interactive role');
    if (!hasTab) missing.push('tabindex');
    const lbl = (el.getAttribute('aria-label') || text(el)).slice(0, 28);
    out.push({
      rule: 'render-clickable-non-control',
      grade: 'fail',
      evidence: name(el) + (lbl ? ' "' + lbl + '"' : '') + ' acts clickable without ' + missing.join(', '),
      at: at(el),
    });
  }
  return out;
}

// scoped runtime probe: same-container controls sharing an accessible name with distinct outcomes
export function glDuplicateNames(P: Probes, all: Element[]): ProbeFinding[] {
  const { name, at } = P.H;
  const scopeSel = 'nav, header, footer, aside, form, dialog, fieldset, ul, ol, table, tbody, section, article, main, [role="toolbar"], [role="menu"], [role="menubar"], [role="tablist"], [role="dialog"], [role="alertdialog"], [role="navigation"], [role="region"], [role="group"]';
  const rowSel = 'li, tr, [role="row"], [role="listitem"]';
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const visibleText = (root: Element): string => {
    let acc = '';
    const walk = (n: Node) => {
      if (n.nodeType === 3) { acc += n.textContent || ''; return; }
      if (n.nodeType !== 1) return;
      const e = n as Element;
      if (e.getAttribute('aria-hidden') === 'true' || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(e.tagName)) return;
      for (const c of Array.from(e.childNodes)) walk(c);
    };
    walk(root);
    return acc.replace(/\s+/g, ' ').trim();
  };
  const accName = (el: Element): string => {
    const lb = (el.getAttribute('aria-labelledby') || '').trim();
    if (lb) {
      const joined = lb.split(/\s+/).map((id) => { const ref = document.getElementById(id); return ref ? visibleText(ref) : ''; }).filter(Boolean).join(' ');
      if (joined) return norm(joined);
    }
    const al = (el.getAttribute('aria-label') || '').trim();
    if (al) return norm(al);
    if (el.tagName === 'INPUT') {
      const tp = ((el as HTMLInputElement).type || '').toLowerCase();
      return norm((el as HTMLInputElement).value || (tp === 'submit' ? 'submit' : tp === 'reset' ? 'reset' : ''));
    }
    const txt = visibleText(el);
    if (txt) return norm(txt);
    const img = el.querySelector('img[alt]');
    if (img) return norm(img.getAttribute('alt') || '');
    const svgTitle = el.querySelector('svg title');
    if (svgTitle) return norm(svgTitle.textContent || '');
    return norm(el.getAttribute('title') || '');
  };
  const outcomeOf = (el: Element, roleGroup: string): string => {
    const parts: string[] = [];
    if (roleGroup === 'link') {
      const raw = el.getAttribute('href') || '';
      try {
        const u = new URL(raw, location.href);
        const hostPrefix = u.origin !== location.origin ? u.host.toLowerCase() : '';
        parts.push('href=' + hostPrefix + (u.pathname.replace(/\/+$/, '') || '/') + u.search + u.hash);
      } catch { if (raw) parts.push('href=' + raw.trim()); }
    }
    for (const k of ['formaction', 'onclick', 'aria-controls', 'aria-haspopup', 'popovertarget', 'data-action', 'data-id', 'data-item-id', 'data-row-id', 'data-order-id', 'data-target', 'data-href']) {
      const v = (el.getAttribute(k) || '').trim();
      if (v) parts.push(k + '=' + v);
    }
    const nm = (el.getAttribute('name') || '').trim();
    const val = (el.getAttribute('value') || '').trim();
    if (nm || val) parts.push('nv=' + nm + ':' + val);
    if (roleGroup === 'button') {
      const form = (el as HTMLButtonElement).form;
      const tp = (el.getAttribute('type') || (form ? 'submit' : 'button')).toLowerCase();
      parts.push('type=' + tp);
      if (form) parts.push('form=' + (form.getAttribute('action') || form.id || 'form'));
    }
    return parts.join('|');
  };
  const rowContextOf = (el: Element, scope: Element): string => {
    const row = el.closest(rowSel);
    if (!row || row === scope || !scope.contains(row)) return '';
    const clone = row.cloneNode(true) as Element;
    for (const c of Array.from(clone.querySelectorAll('button, a, [role="button"], [role="link"]'))) c.remove();
    return norm(clone.textContent || '').slice(0, 60);
  };
  interface Entry { el: Element; outcome: string; rowCtx: string }
  const groups = new Map<Element, Map<string, Entry[]>>();
  for (const el of all) {
    const tag = el.tagName;
    const role = (el.getAttribute('role') || '').trim().toLowerCase();
    const isLink = (tag === 'A' && el.hasAttribute('href')) || role === 'link';
    const isBtn = tag === 'BUTTON' || role === 'button' || (tag === 'INPUT' && /^(?:submit|button|reset)$/i.test((el as HTMLInputElement).type || ''));
    if (!isLink && !isBtn) continue;
    if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') continue;
    const label = accName(el);
    if (!label || /^skip\s+to\s+/.test(label)) continue;
    const roleGroup = isLink ? 'link' : 'button';
    const scope = (el.parentElement ? el.parentElement.closest(scopeSel) : null) || el.parentElement || document.body;
    let byKey = groups.get(scope);
    if (!byKey) { byKey = new Map(); groups.set(scope, byKey); }
    const key = roleGroup + '|' + label;
    const arr = byKey.get(key) || [];
    arr.push({ el, outcome: outcomeOf(el, roleGroup), rowCtx: rowContextOf(el, scope) });
    byKey.set(key, arr);
  }
  const out: ProbeFinding[] = [];
  for (const [scope, byKey] of groups) {
    for (const [key, items] of byKey) {
      if (out.length >= 10 || items.length < 2) continue;
      const outcomes = new Set(items.map((x) => x.outcome).filter(Boolean));
      const rows = new Set(items.map((x) => x.rowCtx).filter(Boolean));
      if (outcomes.size < 2 && rows.size < 2) continue;
      const label = key.slice(key.indexOf('|') + 1);
      out.push({
        rule: 'duplicate-accessible-name',
        grade: 'fail',
        evidence: items.length + ' controls named "' + label.slice(0, 32) + '" in ' + name(scope) + ' trigger distinct outcomes',
        at: at(items[0].el),
      });
    }
  }
  return out;
}

// live DOM hydration signals probe for --before / --kept
export function glKeptHydration(): { visibleTextLen: number; hasEmptyMountShell: boolean; hasLoadingPlaceholder: boolean; ariaBusy: boolean } {
  const mountRe = /^(?:root|app|__next|__nuxt|svelte|sveltekit|mount|main-app|app-root|react-root)$/i;
  const loadRe = /^(?:loading|please\s+wait|initializing|starting|fetching|redirecting|enable\s+javascript)[.\s!…]*$/i;
  const visTxt = (root: Element): string => {
    let acc = '';
    const walk = (n: Node) => {
      if (n.nodeType === 3) { acc += n.textContent || ''; return; }
      if (n.nodeType !== 1) return;
      const e = n as Element;
      if (e.getAttribute('aria-hidden') === 'true' || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(e.tagName)) return;
      for (const c of Array.from(e.childNodes)) walk(c);
    };
    walk(root);
    return acc.replace(/\s+/g, ' ').trim();
  };
  const bodyTxt = document.body ? visTxt(document.body) : '';
  let hasEmptyMountShell = false;
  let ariaBusy = !!(document.body && document.body.getAttribute('aria-busy') === 'true');
  let hasSkel = false;
  for (const el of Array.from(document.body ? document.body.querySelectorAll('*') : [])) {
    if (el.getAttribute('aria-busy') === 'true' && (el.tagName === 'MAIN' || mountRe.test(el.id || '') || el.parentElement === document.body)) ariaBusy = true;
    if (/\b(?:skeleton|spinner|loading-shell|shimmer)\b/i.test(el.getAttribute('class') || '') || el.hasAttribute('data-skeleton') || el.getAttribute('role') === 'progressbar') hasSkel = true;
    if (mountRe.test(el.id || '') || el.tagName === 'APP-ROOT') {
      const t = visTxt(el);
      if (!t || loadRe.test(t)) hasEmptyMountShell = true;
    }
  }
  return { visibleTextLen: bodyTxt.length, hasEmptyMountShell, hasLoadingPlaceholder: loadRe.test(bodyTxt) || (hasSkel && bodyTxt.length < 80), ariaBusy };
}

// live DOM snapshot probe for --before / --kept redesign task-preservation guard
export function glKeptSnapshot(P: Probes): PageSnapshot {
  const { vis } = P.H;
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const quiet = (el: Element) => !!el.closest('script, style, noscript, template, [hidden], [inert], [aria-hidden="true"], dialog:not([open])');
  const rowRe = /\b(?:row|item|card|plan|tier|order|user|member|product|entry|tile)\b/i;
  const emptyTypes = new Set(['hidden', 'submit', 'button', 'reset', 'image']);
  const enterTypes = new Set(['text', 'search', 'email', 'url', 'tel', 'number', 'password']);
  const visTxt = (root: Element): string => {
    let acc = '';
    const walk = (n: Node) => {
      if (n.nodeType === 3) { acc += n.textContent || ''; return; }
      if (n.nodeType !== 1) return;
      const e = n as Element;
      if (e.getAttribute('aria-hidden') === 'true' || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(e.tagName)) return;
      for (const c of Array.from(e.childNodes)) walk(c);
    };
    walk(root);
    return acc.replace(/\s+/g, ' ').trim();
  };
  const labelOf = (el: Element): string => {
    const lb = (el.getAttribute('aria-labelledby') || '').trim();
    if (lb) { const j = lb.split(/\s+/).map((id) => { const ref = document.getElementById(id); return ref ? visTxt(ref) : ''; }).filter(Boolean).join(' '); if (j) return j; }
    const al = (el.getAttribute('aria-label') || '').trim();
    if (al) return al;
    if (el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA') {
      const tp = ((el as HTMLInputElement).type || 'text').toLowerCase();
      if (el.tagName === 'INPUT' && (tp === 'submit' || tp === 'button' || tp === 'reset')) return (el as HTMLInputElement).value || (tp === 'submit' ? 'Submit' : tp === 'reset' ? 'Reset' : '');
      const lbls = (el as HTMLInputElement).labels;
      if (lbls && lbls.length) { const t = visTxt(lbls[0]); if (t) return t; }
      return (el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '').trim();
    }
    return visTxt(el) || (el.querySelector('img[alt]')?.getAttribute('alt') || el.querySelector('svg title')?.textContent || el.getAttribute('title') || el.getAttribute('name') || '').trim();
  };
  const lmOf = (el: Element): string => {
    const m = el.closest('nav, [role="navigation"], header, footer, aside, main, form, [role="search"], dialog, [role="dialog"], section, article');
    if (!m) return 'body';
    const r = (m.getAttribute('role') || '').toLowerCase();
    return r === 'navigation' ? 'nav' : r === 'search' ? 'form' : r === 'dialog' ? 'dialog' : m.tagName.toLowerCase();
  };
  const ctxOf = (el: Element, own: string): string => {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      if (!/^(TR|LI|ARTICLE|FIELDSET)$/.test(p.tagName) && !(p.tagName === 'DIV' && rowRe.test(p.getAttribute('class') || ''))) continue;
      const clone = p.cloneNode(true) as Element;
      for (const c of Array.from(clone.querySelectorAll('button, a'))) c.remove();
      const t = norm(clone.textContent || '');
      if (t && t !== own) return t.slice(0, 60);
    }
    return '';
  };
  const entityFrom = (el: Element, handler: string): string | undefined => {
    for (const k of ['data-id', 'data-item-id', 'data-row-id', 'data-order-id']) { const v = (el.getAttribute(k) || '').trim().toLowerCase(); if (v) return v; }
    const m = /\(\s*['"]?([a-zA-Z0-9_-]+)['"]?\s*\)/.exec(handler);
    return m ? m[1].toLowerCase() : undefined;
  };
  const scripts = Array.from(document.scripts);
  const hasExtScript = scripts.some((s) => !!(s.getAttribute('src') || '').trim());
  const inlineJs = scripts.filter((s) => !(s.getAttribute('src') || '').trim()).map((s) => s.textContent || '').join('\n')
    + '\n' + Array.from(document.querySelectorAll('[onclick]')).map((e) => e.getAttribute('onclick') || '').join('\n');
  const boundIds = new Set<string>();
  for (const m of inlineJs.matchAll(/(?:getElementById\(\s*['"]([^'"]+)['"]\)|querySelector(?:All)?\(\s*['"]#([a-zA-Z0-9_-]+)['"]\))/g)) { const h = m[1] || m[2]; if (h) boundIds.add(h); }
  const controls: ControlRecord[] = [];
  const btnMeta: Array<{ rec: ControlRecord; el: Element; hasKb: boolean }> = [];
  const formMap = new Map<HTMLFormElement, { fields: Set<string>; enterInputs: number; totalFields: number; okSubmit: boolean; disSubmit: boolean; submitMethods: Set<string>; action: string | undefined; method: string; handler: string | undefined; label: string; landmark: string; stableId: string | undefined }>();
  for (const f of Array.from(document.querySelectorAll('form'))) {
    if (quiet(f) || !vis(f)) continue;
    const rawAct = (f.getAttribute('action') || '').trim();
    const h = (f.getAttribute('onsubmit') || '').trim() || undefined;
    formMap.set(f as HTMLFormElement, { fields: new Set(), enterInputs: 0, totalFields: 0, okSubmit: !!h, disSubmit: false, submitMethods: new Set(), action: rawAct || undefined, method: (f.getAttribute('method') || 'get').trim().toLowerCase(), handler: h, label: labelOf(f) || (rawAct ? 'form ' + rawAct : 'form'), landmark: lmOf(f), stableId: (f.id || f.getAttribute('data-testid') || '').trim().toLowerCase() || undefined });
  }
  for (const el of Array.from(document.body ? document.body.querySelectorAll('a, button, input, select, textarea, [role="button"], [role="link"]') : [])) {
    if (quiet(el) || !vis(el)) continue;
    const tag = el.tagName, role = (el.getAttribute('role') || '').trim().toLowerCase();
    const disabled = el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true';
    const rawLbl = labelOf(el), label = norm(rawLbl), lm = lmOf(el), click = (el.getAttribute('onclick') || '').trim();
    const dataAction = (el.getAttribute('data-action') || '').trim().toLowerCase() || undefined;
    const target = (el.getAttribute('aria-controls') || el.getAttribute('popovertarget') || el.getAttribute('data-target') || '').trim().toLowerCase() || undefined;
    const stableId = (el.getAttribute('data-testid') || el.id || dataAction || '').trim().toLowerCase() || undefined;
    const entityKey = entityFrom(el, click);
    if (tag === 'A' || role === 'link') {
      const rawHref = el.getAttribute('href') || '';
      if (/^skip\s+to\s+(?:main|content|navigation)/i.test(label) && /^#[a-z]/i.test(rawHref.trim())) continue;
      const dead = !rawHref.trim() || /^(?:#!?|javascript:.*)$/i.test(rawHref.trim());
      const op = !disabled && (!dead || !!click);
      controls.push({ index: controls.length, line: 1, kind: (lm === 'nav' || lm === 'header') ? 'nav-link' : 'link', label, rawLabel: rawLbl || rawHref || 'link', landmark: lm, context: ctxOf(el, label), outcome: { href: dead ? undefined : rawHref.trim(), handler: click || undefined, stableId, entityKey, explicitWire: true }, operational: op, brokenReason: disabled ? 'link is disabled' : !op ? 'link has dead destination' : undefined });
      continue;
    }
    if (tag === 'BUTTON' || role === 'button' || (tag === 'INPUT' && /^(?:submit|button|reset)$/i.test((el as HTMLInputElement).type || ''))) {
      const formEl = (el as HTMLButtonElement).form || null, fRec = formEl ? formMap.get(formEl) : undefined;
      const tp = (el.getAttribute('type') || '').trim().toLowerCase();
      const isSubmit = tag === 'INPUT' ? tp === 'submit' : (tp === 'submit' || (!tp && !!formEl && tag === 'BUTTON'));
      const fa = (el.getAttribute('formaction') || '').trim() || undefined;
      const fm = (el.getAttribute('formmethod') || '').trim().toLowerCase() || undefined;
      const effMethod = fm || fRec?.method;
      const nm = (el.getAttribute('name') || '').trim().toLowerCase(), val = (el.getAttribute('value') || '').trim().toLowerCase();
      const ti = el.getAttribute('tabindex'), hasKb = tag === 'BUTTON' || tag === 'INPUT' || (ti !== null && !/^-\d+$/.test(ti.trim()));
      if (isSubmit && fRec) { if (!disabled) { fRec.okSubmit = true; fRec.submitMethods.add(effMethod || fRec.method); } else fRec.disSubmit = true; }
      const unattached = isSubmit && !formEl && !fa && !click, op = !disabled && hasKb && !unattached;
      const rec: ControlRecord = { index: controls.length, line: 1, kind: isSubmit ? 'submit' : 'button', label, rawLabel: rawLbl || 'button', landmark: lm, context: ctxOf(el, label), outcome: { action: fa || (isSubmit ? fRec?.action : undefined), method: isSubmit ? effMethod : undefined, handler: click || undefined, formRef: fRec ? (fRec.action || fRec.stableId || 'form') : undefined, inputType: tp || (isSubmit ? 'submit' : 'button'), nameValue: nm && val ? nm + '=' + val : undefined, target, stableId, entityKey, explicitWire: !!(click || fa || target || dataAction || isSubmit || tp === 'reset' || (el.id && boundIds.has(el.id))) }, operational: op, brokenReason: disabled ? 'control is disabled' : !hasKb ? 'custom role="button" lacks keyboard tabindex' : unattached ? 'submit button is not attached to a form' : undefined };
      controls.push(rec);
      if (rec.kind === 'button') btnMeta.push({ rec, el, hasKb });
      continue;
    }
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') {
      const tp = tag === 'INPUT' ? ((el as HTMLInputElement).type || 'text').toLowerCase() : tag.toLowerCase();
      if (tag === 'INPUT' && emptyTypes.has(tp)) continue;
      const fk = ((el.getAttribute('name') || el.id || el.getAttribute('aria-label') || tp).trim().toLowerCase()).replace(/\[\]$/, '');
      const fRec = (el as HTMLInputElement).form ? formMap.get((el as HTMLInputElement).form!) : undefined;
      if (fRec) {
        if (!disabled && fk) { fRec.fields.add(fk); fRec.totalFields++; if (tag === 'INPUT' && enterTypes.has(tp)) fRec.enterInputs++; }
        continue;
      }
      controls.push({ index: controls.length, line: 1, kind: 'input', label, rawLabel: rawLbl || fk, landmark: lm, context: ctxOf(el, label), outcome: { inputType: tp, stableId: stableId || fk, entityKey }, operational: !disabled, brokenReason: disabled ? 'input control is disabled' : undefined });
    }
  }
  P.keptStepCheck(btnMeta, inlineJs, hasExtScript);
  for (const fRec of formMap.values()) {
    const enterSubmit = !fRec.okSubmit && !fRec.disSubmit && !!fRec.action && fRec.enterInputs === 1 && fRec.totalFields === 1;
    const op = fRec.okSubmit || enterSubmit;
    const effMethod = fRec.submitMethods.size === 1 ? Array.from(fRec.submitMethods)[0] : fRec.method;
    controls.push({ index: controls.length, line: 1, kind: 'form', label: norm(fRec.label), rawLabel: fRec.label, landmark: fRec.landmark, context: '', outcome: { action: fRec.action, method: effMethod, handler: fRec.handler, fields: Array.from(fRec.fields).sort(), stableId: fRec.stableId, explicitWire: true }, operational: op, brokenReason: !op ? (fRec.disSubmit ? 'form submit button is disabled' : 'form has no operational submit button or submit handler') : undefined });
  }
  const pageOrigin = location.origin && /^https?:/i.test(location.origin) ? location.origin.toLowerCase() : undefined;
  return { source: location.href, pageOrigin, controls, ...P.keptHydration() };
}

/** Exempt boundary-disabled directional stepper/pager buttons when their own control/group is dynamically toggled and keyboard-accessible. */
export function glKeptStepCheck(
  btnMeta: Array<{ rec: ControlRecord; el: Element; hasKb: boolean }>,
  inlineJs: string,
  hasExtScript: boolean,
): void {
  const dynRe = /\.\s*(?:disabled\s*=(?!=)(?!\s*(?:true\b|['"]true['"]))|(?:remove|toggle)Attribute\s*\(\s*['"](?:aria-)?disabled['"]|setAttribute\s*\(\s*['"]aria-disabled['"]\s*,(?!\s*['"]true['"])|ariaDisabled\s*=(?!=)(?!\s*['"]true['"]))/gi;
  const genericCls = new Set(['btn', 'button', 'control', 'ctl', 'icon', 'disabled', 'active', 'primary', 'secondary', 'ghost', 'outline', 'small', 'large', 'sm', 'md', 'lg', 'xs', 'xl']);
  const genericVar = /^(?:el|elem|element|btn|button|b|ctrl|control|item|node|target|cur|current|e|t)$/i;
  const varTargets = new Map<string, string>();
  for (const m of inlineJs.matchAll(/(?:const|let|var)\s+([a-zA-Z_$][\w$]*)\s*=\s*[^;\n]*?(?:getElementById\(\s*['"]([^'"]+)['"]\)|querySelector(?:All)?\(\s*['"]([^'"]+)['"]\))/g)) {
    const t = (m[2] || m[3] || '').trim().toLowerCase();
    if (m[1] && t) varTargets.set(m[1], t);
  }
  const writes: Array<{ target: string | null; ident: string | null; isThis: boolean }> = [];
  for (let m = dynRe.exec(inlineJs); m; m = dynRe.exec(inlineJs)) {
    const expr = (inlineJs.slice(Math.max(0, m.index - 180), m.index).split(/[;{}\r\n,?:]|&&|\|\|/).pop() || '').trim();
    const direct = /(?:getElementById\(\s*['"]([^'"]+)['"]\)|querySelector(?:All)?\(\s*['"]([^'"]+)['"]\))\s*$/.exec(expr);
    if (direct) { writes.push({ target: (direct[1] || direct[2] || '').trim().toLowerCase(), ident: null, isThis: false }); continue; }
    const im = /([a-zA-Z_$][\w$]*)(?:\s*\[[^\]]*\])?\s*$/.exec(expr);
    const ident = im ? im[1] : null;
    if (ident === 'this') writes.push({ target: null, ident: 'this', isThis: true });
    else if (ident && varTargets.has(ident)) writes.push({ target: varTargets.get(ident)!, ident, isThis: false });
    else writes.push({ target: null, ident, isThis: false });
  }
  const elTokens = (el: Element): string[] => {
    const out: string[] = [];
    for (const k of ['id', 'data-action', 'data-testid', 'aria-controls', 'name']) { const v = (el.getAttribute(k) || '').trim().toLowerCase(); if (v) out.push(v); }
    for (const c of (el.getAttribute('class') || '').trim().toLowerCase().split(/\s+/).filter(Boolean)) if (!genericCls.has(c)) out.push(c);
    return out;
  };
  const stepDir = (raw: string, el: Element): { g: string; s: string } | null => {
    const sym = raw.trim();
    if (/^[-\u2212\u2013]$/.test(sym)) return { g: 'qty', s: 'a' }; if (/^[+]$/.test(sym)) return { g: 'qty', s: 'b' };
    if (/^(?:[<\u2039\u00ab\u2190\u25c0]|prev\.?)$/i.test(sym)) return { g: 'page', s: 'a' }; if (/^(?:[>\u203a\u00bb\u2192\u25b6]|next)$/i.test(sym)) return { g: 'page', s: 'b' };
    const c = (raw + ' ' + (el.getAttribute('data-action') || '') + ' ' + el.id + ' ' + (el.getAttribute('aria-label') || '')).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
    const t = new Set(c.split(/[^a-z0-9]+/).filter(Boolean));
    const qa = t.has('dec') || t.has('decr') || t.has('decrement') || t.has('decrease') || t.has('minus') || t.has('subtract') || t.has('less') || t.has('fewer') || /\bstep[-_\s]?down\b/.test(c);
    const qb = t.has('inc') || t.has('incr') || t.has('increment') || t.has('increase') || t.has('plus') || t.has('more') || /\bstep[-_\s]?up\b/.test(c);
    if (qa !== qb) return { g: 'qty', s: qa ? 'a' : 'b' };
    const pa = t.has('prev') || t.has('previous') || t.has('first') || t.has('older') || t.has('earlier') || t.has('back');
    const pb = t.has('next') || t.has('last') || t.has('newer') || t.has('forward');
    if (pa !== pb) return { g: 'page', s: pa ? 'a' : 'b' };
    const za = /\bzoom[-_\s]?out\b/.test(c), zb = /\bzoom[-_\s]?in\b/.test(c);
    return za !== zb ? { g: 'zoom', s: za ? 'a' : 'b' } : null;
  };
  const stepRoot = (el: Element): Element | null => { let p = el.parentElement; if (p && p.tagName === 'LI') p = p.parentElement; return !p || /^(?:BODY|HTML|MAIN|FORM|TABLE|TBODY|SECTION|ARTICLE)$/.test(p.tagName) ? null : p; };
  const inDisFs = (el: Element): boolean => { let leg = false; for (let p = el.parentElement; p; p = p.parentElement) { if (p.tagName === 'LEGEND') leg = true; if (p.tagName === 'FIELDSET' && !leg && p.hasAttribute('disabled')) return true; if (p.tagName === 'FIELDSET') leg = false; } return false; };
  const lowerJs = inlineJs.toLowerCase();
  const rows = btnMeta.map((b) => ({ ...b, dir: stepDir(b.rec.rawLabel, b.el), root: stepRoot(b.el), fs: inDisFs(b.el) }));
  for (const b of rows) {
    if (b.rec.operational || b.rec.brokenReason !== 'control is disabled' || b.fs || !b.dir || !b.root) continue;
    const ctrlToks = elTokens(b.el), grpToks = elTokens(b.root);
    const ownOc = b.el.getAttribute('onclick') || '';
    dynRe.lastIndex = 0;
    const refd = ctrlToks.some((t) => t.length >= 2 && lowerJs.includes(t)) || grpToks.some((t) => t.length >= 3 && lowerJs.includes(t));
    const togglesThis = (!!ownOc && dynRe.test(ownOc)) || writes.some((w) => {
      if (w.isThis) return false;
      if (w.target) { const cl = w.target.replace(/^[#.]/, ''); return ctrlToks.some((t) => t === cl || w.target!.includes(t)) || grpToks.some((t) => t === cl || w.target!.includes(t)); }
      if (!w.ident) return false;
      const il = w.ident.toLowerCase();
      return ctrlToks.some((t) => t.length >= 3 && (il.includes(t.replace(/[^a-z0-9]/g, '')) || t.replace(/[^a-z0-9]/g, '').includes(il))) || (refd && genericVar.test(w.ident));
    });
    if (!togglesThis && !(hasExtScript && b.rec.outcome.explicitWire)) continue;
    if (rows.some((o) => o !== b && o.rec.operational && o.root === b.root && o.dir && o.dir.g === b.dir!.g && o.dir.s !== b.dir!.s)) {
      if (!b.hasKb) { b.rec.brokenReason = 'custom role="button" lacks keyboard tabindex'; continue; }
      b.rec.operational = true;
      b.rec.brokenReason = undefined;
    }
  }
}
