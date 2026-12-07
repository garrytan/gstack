// gstack-taste-canvas: zero-dependency interactive specimen canvas runtime for /design-taste.
// Clean-room MIT implementation inspired by ibelick/skills (MIT, Copyright (c) 2026 Julien Thibeaut;
// see NOTICE.md and licenses/MIT-ibelick.txt).
// Zero external dependencies, zero CDN requests, zero unsafe HTML string sinks.
//
// Usage:
//   Include taste-canvas.js via script src or inline script tag, then mount:
//   <gstack-taste-canvas title="Reference Taste Specimen">
//     <section data-piece="palette" data-title="Palette" data-width="520">
//       <button data-copy="#0F172A" data-contrast-on="#FFFFFF">#0F172A</button>
//     </section>
//     <section data-piece="type-scale" data-title="Type Scale" data-width="560">
//       <h1 data-type-sample>Measured display heading</h1>
//     </section>
//     <section data-piece="interactive" data-title="Hover States" data-width="520">
//       <button data-hover-specimen>Primary Action</button>
//     </section>
//   </gstack-taste-canvas>
(() => {
  'use strict';

  const TAG = 'gstack-taste-canvas';
  const MIN_ZOOM = 0.2;
  const MAX_ZOOM = 3.0;
  const DEFAULT_GAP = 48;
  const DEFAULT_PAD = 48;
  const DEFAULT_ROW_WIDTH = 1240;

  function parseAlphaToken(raw) {
    if (raw == null || raw === '') return 1;
    const s = String(raw).trim();
    if (s.endsWith('%')) {
      const p = Number(s.slice(0, -1));
      return Number.isFinite(p) ? Math.max(0, Math.min(1, p / 100)) : null;
    }
    const n = Number(s);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : null;
  }

  function parseCssColor(raw) {
    if (typeof raw !== 'string') return null;
    const s = raw.trim().toLowerCase();
    if (!s) return null;
    if (s === 'white') return { r: 255, g: 255, b: 255, a: 1 };
    if (s === 'black') return { r: 0, g: 0, b: 0, a: 1 };
    if (s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
    const hex = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(s);
    if (hex) {
      const h = hex[1];
      if (h.length === 3 || h.length === 4) {
        return {
          r: parseInt(h[0] + h[0], 16),
          g: parseInt(h[1] + h[1], 16),
          b: parseInt(h[2] + h[2], 16),
          a: h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1,
        };
      }
      return {
        r: parseInt(h.slice(0, 2), 16),
        g: parseInt(h.slice(2, 4), 16),
        b: parseInt(h.slice(4, 6), 16),
        a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
      };
    }
    const rgb = /^rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*([^\s)]+))?\s*\)$/.exec(s);
    if (rgb) {
      const a = parseAlphaToken(rgb[4]);
      if (a == null) return null;
      return {
        r: Math.max(0, Math.min(255, Math.round(Number(rgb[1])))),
        g: Math.max(0, Math.min(255, Math.round(Number(rgb[2])))),
        b: Math.max(0, Math.min(255, Math.round(Number(rgb[3])))),
        a,
      };
    }
    return null;
  }

  function relativeLuminance(rgb) {
    const ch = [rgb.r, rgb.g, rgb.b].map((v) => {
      const s = v / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  }

  function contrastRatio(fgRaw, bgRaw) {
    const fg = typeof fgRaw === 'string' ? parseCssColor(fgRaw) : fgRaw;
    const bg = typeof bgRaw === 'string' ? parseCssColor(bgRaw) : bgRaw;
    if (!fg || !bg) return null;
    const bgAlpha = typeof bg.a === 'number' ? bg.a : 1;
    if (bgAlpha < 0.999) return null;
    const fgAlpha = typeof fg.a === 'number' ? fg.a : 1;
    const effectiveFg = fgAlpha < 1
      ? {
          r: fg.r * fgAlpha + bg.r * (1 - fgAlpha),
          g: fg.g * fgAlpha + bg.g * (1 - fgAlpha),
          b: fg.b * fgAlpha + bg.b * (1 - fgAlpha),
        }
      : fg;
    const l1 = relativeLuminance(effectiveFg);
    const l2 = relativeLuminance(bg);
    const hi = Math.max(l1, l2);
    const lo = Math.min(l1, l2);
    return (hi + 0.05) / (lo + 0.05);
  }

  function wcagGrade(ratio) {
    if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return 'Fail';
    if (ratio >= 7) return 'AAA';
    if (ratio >= 4.5) return 'AA';
    if (ratio >= 3) return 'AA Large';
    return 'Fail';
  }

  function packSkyline(items, opts) {
    const cfg = opts || {};
    const maxRowWidth = Math.max(320, Number(cfg.maxRowWidth) || DEFAULT_ROW_WIDTH);
    const gap = Math.max(0, Number(cfg.gap) || DEFAULT_GAP);
    const padding = Math.max(0, Number(cfg.padding) || DEFAULT_PAD);
    const placements = [];
    const skyline = [{ x: padding, y: padding, w: maxRowWidth }];
    let maxRight = padding;
    let maxBottom = padding;

    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      const w = Math.max(160, Math.round(Number(item.width) || 480));
      const h = Math.max(80, Math.round(Number(item.height) || 260));
      let bestY = Infinity;
      let bestX = padding;

      for (let i = 0; i < skyline.length; i++) {
        let spanW = 0;
        let peakY = 0;
        let j = i;
        while (j < skyline.length && spanW < w) {
          if (skyline[j].y > peakY) peakY = skyline[j].y;
          spanW += skyline[j].w;
          j++;
        }
        if (spanW >= w && peakY < bestY) {
          bestY = peakY;
          bestX = skyline[i].x;
        }
      }

      if (!Number.isFinite(bestY)) {
        bestX = padding;
        bestY = maxBottom + (placements.length ? gap : 0);
        skyline.length = 0;
        skyline.push({ x: padding, y: bestY + h + gap, w: Math.max(maxRowWidth, w + gap) });
      } else {
        const newEnd = Math.min(padding + maxRowWidth, bestX + w + gap);
        const newNode = { x: bestX, y: bestY + h + gap, w: newEnd - bestX };
        const nextSkyline = [];
        let inserted = false;
        for (let k = 0; k < skyline.length; k++) {
          const seg = skyline[k];
          const segEnd = seg.x + seg.w;
          if (segEnd <= bestX) {
            nextSkyline.push(seg);
          } else if (seg.x >= newEnd) {
            if (!inserted) { nextSkyline.push(newNode); inserted = true; }
            nextSkyline.push(seg);
          } else {
            if (seg.x < bestX) nextSkyline.push({ x: seg.x, y: seg.y, w: bestX - seg.x });
            if (!inserted) { nextSkyline.push(newNode); inserted = true; }
            if (segEnd > newEnd) nextSkyline.push({ x: newEnd, y: seg.y, w: segEnd - newEnd });
          }
        }
        if (!inserted) nextSkyline.push(newNode);
        skyline.length = 0;
        for (let k = 0; k < nextSkyline.length; k++) {
          const cur = nextSkyline[k];
          const prev = skyline[skyline.length - 1];
          if (prev && prev.y === cur.y && prev.x + prev.w === cur.x) prev.w += cur.w;
          else skyline.push(cur);
        }
      }

      placements.push({ id: item.id || ('piece-' + (idx + 1)), x: bestX, y: bestY, width: w, height: h });
      if (bestX + w > maxRight) maxRight = bestX + w;
      if (bestY + h > maxBottom) maxBottom = bestY + h;
    }

    return {
      placements,
      width: maxRight + padding,
      height: maxBottom + padding,
    };
  }

  function extractRootCssVariables(doc) {
    const vars = [];
    const seen = new Set();
    const styles = doc ? doc.querySelectorAll('style') : [];
    const rootBlockRe = /:root\s*\{([\s\S]*?)\}/g;
    const varDeclRe = /(--[a-zA-Z0-9_-]+)\s*:\s*([^;{}]+);?/g;
    for (let i = 0; i < styles.length; i++) {
      const css = styles[i].textContent || '';
      let bm;
      while ((bm = rootBlockRe.exec(css)) !== null) {
        let vm;
        while ((vm = varDeclRe.exec(bm[1])) !== null) {
          const name = vm[1].trim();
          const val = vm[2].trim();
          if (!seen.has(name)) {
            seen.add(name);
            vars.push('  ' + name + ': ' + val + ';');
          }
        }
      }
    }
    if (vars.length === 0) return '';
    return ':root {\n' + vars.join('\n') + '\n}';
  }

  const API = { parseCssColor, relativeLuminance, contrastRatio, wcagGrade, packSkyline, extractRootCssVariables };
  if (typeof globalThis !== 'undefined') globalThis.GstackTasteCanvas = API;

  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof customElements === 'undefined') return;
  if (customElements.get(TAG)) return;

  const SHADOW_CSS = [
    ':host{all:initial;display:flex;flex-direction:column;width:100%;height:100vh;min-height:480px;overflow:hidden;overscroll-behavior:none;overscroll-behavior-x:none;background:#f4f4f5;color:#18181b;font:13px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;box-sizing:border-box}',
    '*{box-sizing:border-box}',
    '.hud{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px 14px;background:rgba(255,255,255,0.92);border-bottom:1px solid #e4e4e7;backdrop-filter:blur(8px);z-index:20;flex:0 0 auto}',
    '.title{font-weight:600;font-size:13px;letter-spacing:-0.01em;margin-right:4px;white-space:nowrap}',
    '.sep{width:1px;height:18px;background:#e4e4e7;flex:0 0 auto}',
    '.group{display:flex;align-items:center;gap:4px;flex-wrap:wrap}',
    '.pills{display:flex;align-items:center;gap:4px;flex-wrap:wrap;max-width:42vw}',
    '.btn{appearance:none;border:1px solid #d4d4d8;background:#fff;color:#18181b;border-radius:6px;padding:4px 9px;font:12px/1.2 inherit;cursor:pointer;min-height:28px;white-space:nowrap;transition:background-color 120ms ease,border-color 120ms ease}',
    '.btn:hover{background:#f4f4f5;border-color:#a1a1aa}',
    '.btn:focus-visible{outline:2px solid #2563eb;outline-offset:2px}',
    '.btn[aria-pressed="true"]{background:#18181b;color:#fff;border-color:#18181b}',
    '.sample-input{border:1px solid #d4d4d8;background:#fff;color:#18181b;border-radius:6px;padding:4px 8px;font:12px/1.2 inherit;min-height:28px;width:160px}',
    '.sample-input:focus-visible{outline:2px solid #2563eb;outline-offset:1px}',
    '.zoom-readout{font-variant-numeric:tabular-nums;min-width:44px;text-align:center;font-size:12px;color:#52525b}',
    '.spacer{flex:1 1 auto}',
    '.viewport{position:relative;flex:1 1 auto;overflow:hidden;overscroll-behavior:none;overscroll-behavior-x:none;touch-action:none;cursor:grab;background-image:radial-gradient(#d4d4d8 1px,transparent 1px);background-size:20px 20px}',
    '.viewport.panning{cursor:grabbing;user-select:none}',
    '.viewport.solo{overflow:auto;cursor:default;touch-action:auto;background-image:none;background:#fafafa;display:flex;align-items:flex-start;justify-content:center;padding:32px}',
    '.stage{position:absolute;top:0;left:0;transform-origin:0 0;will-change:transform}',
    '.viewport.solo .stage{position:relative;transform:none !important;width:auto;height:auto}',
    '.toast{position:fixed;right:16px;bottom:16px;z-index:40;background:#18181b;color:#fafafa;padding:7px 12px;border-radius:8px;font:12px/1.3 inherit;opacity:0;transform:translateY(6px);pointer-events:none;transition:opacity 140ms ease,transform 140ms ease}',
    '.toast.show{opacity:1;transform:translateY(0)}',
    '@media (prefers-reduced-motion: reduce){.btn,.toast{transition:none}}',
  ].join('');

  const LIGHT_STYLE_ID = 'gstack-taste-canvas-light-styles';
  const LIGHT_CSS = [
    'gstack-taste-canvas [data-piece]{position:absolute;box-sizing:border-box}',
    'gstack-taste-canvas[data-solo] [data-piece]{position:relative;left:auto !important;top:auto !important}',
    'gstack-taste-canvas[data-solo] [data-piece][hidden]{display:none !important}',
    '.gstack-piece-bar{position:absolute;left:0;bottom:calc(100% + 8px);display:flex;align-items:center;gap:6px;transform:scale(var(--gstack-inv-zoom,1));transform-origin:bottom left;white-space:nowrap;font:500 12px/1.2 system-ui,-apple-system,sans-serif;color:#52525b;z-index:5}',
    '.gstack-piece-chip{appearance:none;border:1px solid #d4d4d8;background:rgba(255,255,255,0.92);color:#27272a;border-radius:5px;padding:2px 7px;font:11px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;cursor:pointer}',
    '.gstack-piece-chip:hover{background:#f4f4f5;border-color:#a1a1aa}',
    '.gstack-piece-chip:focus-visible{outline:2px solid #2563eb;outline-offset:2px}',
    '.gstack-contrast-badge{display:inline-flex;align-items:center;gap:4px;margin-left:6px;padding:1px 6px;border-radius:999px;font:600 11px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;border:1px solid rgba(0,0,0,0.14);background:rgba(255,255,255,0.88);color:#18181b;vertical-align:middle}',
    '.gstack-contrast-badge[data-wcag-grade="Fail"]{background:#fef2f2;color:#991b1b;border-color:#fecaca}',
    '.gstack-contrast-badge[data-wcag-grade="AAA"]{background:#ecfdf5;color:#065f46;border-color:#a7f3d0}',
    '.gstack-type-meta{display:inline-block;margin-left:8px;padding:1px 6px;border-radius:4px;font:500 11px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;background:rgba(24,24,27,0.06);color:#52525b;vertical-align:middle}',
    '[data-copy],[data-token]{cursor:pointer}',
    '[data-copy]:focus-visible,[data-token]:focus-visible{outline:2px solid #2563eb;outline-offset:2px}',
    'gstack-taste-canvas[data-sim-state="focus"] [data-hover-specimen],gstack-taste-canvas[data-sim-state="focus"] [data-state-demo]{outline:2px solid #2563eb;outline-offset:2px}',
    '@media (prefers-reduced-motion: reduce){gstack-taste-canvas *{transition:none !important;animation:none !important}}',
  ].join('');

  function createEl(tag, attrs, text) {
    const n = document.createElement(tag);
    if (attrs) {
      const keys = Object.keys(attrs);
      for (let i = 0; i < keys.length; i++) n.setAttribute(keys[i], attrs[keys[i]]);
    }
    if (text != null) n.textContent = String(text);
    return n;
  }

  function isTypingTarget(target) {
    if (!target || typeof target !== 'object') return false;
    const tag = (target.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return true;
    return tag === 'INPUT';
  }

  function canScrollElement(el, dx, dy, stopAt) {
    let cur = el;
    while (cur && cur !== stopAt && cur !== document.body && cur !== document.documentElement) {
      if (cur instanceof Element) {
        const cs = window.getComputedStyle(cur);
        const oy = cs.overflowY;
        const ox = cs.overflowX;
        if (Math.abs(dy) >= Math.abs(dx) && (oy === 'auto' || oy === 'scroll') && cur.scrollHeight > cur.clientHeight + 1) {
          if ((dy > 0 && cur.scrollTop + cur.clientHeight < cur.scrollHeight - 1) || (dy < 0 && cur.scrollTop > 0)) return true;
        }
        if (Math.abs(dx) > Math.abs(dy) && (ox === 'auto' || ox === 'scroll') && cur.scrollWidth > cur.clientWidth + 1) {
          if ((dx > 0 && cur.scrollLeft + cur.clientWidth < cur.scrollWidth - 1) || (dx < 0 && cur.scrollLeft > 0)) return true;
        }
      }
      cur = cur.parentNode;
    }
    return false;
  }

  function copyText(value) {
    const text = String(value || '');
    if (!text) return Promise.resolve(false);
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(text).then(() => true, () => fallbackCopy(text));
    }
    return Promise.resolve(fallbackCopy(text));
  }

  function fallbackCopy(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  function ensureLightStyles() {
    if (document.getElementById(LIGHT_STYLE_ID)) return;
    const style = createEl('style', { id: LIGHT_STYLE_ID }, LIGHT_CSS);
    (document.head || document.documentElement).appendChild(style);
  }

  class TasteCanvasElement extends HTMLElement {
    constructor() {
      super();
      this._tx = 0;
      this._ty = 0;
      this._zoom = 1;
      this._raf = 0;
      this._spaceDown = false;
      this._dragging = false;
      this._dragStart = null;
      this._soloId = null;
      this._simState = 'rest';
      this._bounds = { width: 1200, height: 800 };
      this._placements = new Map();
      this._toastTimer = 0;
    }

    connectedCallback() {
      ensureLightStyles();
      if (!this._root) this._buildShadow();
      this._bindEvents();
      const params = new URLSearchParams(window.location.search);
      const solo = params.get('solo');
      if (solo) this._soloId = solo;
      requestAnimationFrame(() => {
        this._enhancePieces();
        this._layoutPieces();
        if (this._soloId) this._applySolo(this._soloId, false);
        else this.fitToView();
      });
    }

    disconnectedCallback() {
      this._unbindEvents();
      if (this._raf) cancelAnimationFrame(this._raf);
      if (this._toastTimer) clearTimeout(this._toastTimer);
    }

    _buildShadow() {
      this._root = this.attachShadow({ mode: 'open' });
      this._root.appendChild(createEl('style', null, SHADOW_CSS));

      const hud = createEl('header', { class: 'hud', role: 'toolbar', 'aria-label': 'Taste specimen controls' });
      this._titleEl = createEl('span', { class: 'title' }, this.getAttribute('title') || 'Taste Specimen Canvas');
      this._pillsEl = createEl('div', { class: 'pills' });

      const stateGroup = createEl('div', { class: 'group', role: 'group', 'aria-label': 'Interactive state' });
      this._stateButtons = {};
      ['rest', 'hover', 'focus'].forEach((st) => {
        const label = st[0].toUpperCase() + st.slice(1);
        const btn = createEl('button', { class: 'btn', type: 'button', 'aria-pressed': st === 'rest' ? 'true' : 'false' }, label);
        btn.addEventListener('click', () => this.setSimState(st));
        this._stateButtons[st] = btn;
        stateGroup.appendChild(btn);
      });

      this._sampleInput = createEl('input', {
        class: 'sample-input',
        type: 'text',
        placeholder: 'Live type sample...',
        'aria-label': 'Live type scale sample text',
      });
      this._sampleInput.addEventListener('input', () => this._updateTypeSamples(this._sampleInput.value));

      this._copyRootBtn = createEl('button', { class: 'btn', type: 'button' }, 'Copy :root');
      this._copyRootBtn.addEventListener('click', () => {
        const css = extractRootCssVariables(document);
        if (!css) { this._notify('No :root tokens found'); return; }
        copyText(css).then((ok) => this._notify(ok ? 'Copied :root CSS tokens' : 'Copy failed'));
      });

      this._exitSoloBtn = createEl('button', { class: 'btn', type: 'button', hidden: '' }, 'Back to canvas');
      this._exitSoloBtn.addEventListener('click', () => this._applySolo(null, true));

      const zoomGroup = createEl('div', { class: 'group', role: 'group', 'aria-label': 'Zoom controls' });
      const zoomOut = createEl('button', { class: 'btn', type: 'button', 'aria-label': 'Zoom out' }, '−');
      this._zoomReadout = createEl('span', { class: 'zoom-readout' }, '100%');
      const zoomIn = createEl('button', { class: 'btn', type: 'button', 'aria-label': 'Zoom in' }, '+');
      const fitBtn = createEl('button', { class: 'btn', type: 'button' }, 'Fit');
      const resetBtn = createEl('button', { class: 'btn', type: 'button' }, '100%');
      zoomOut.addEventListener('click', () => this.zoomBy(1 / 1.2));
      zoomIn.addEventListener('click', () => this.zoomBy(1.2));
      fitBtn.addEventListener('click', () => this.fitToView());
      resetBtn.addEventListener('click', () => this.setZoom(1));
      zoomGroup.append(zoomOut, this._zoomReadout, zoomIn, fitBtn, resetBtn);

      hud.append(
        this._titleEl,
        createEl('span', { class: 'sep' }),
        this._pillsEl,
        createEl('span', { class: 'spacer' }),
        stateGroup,
        this._sampleInput,
        this._copyRootBtn,
        this._exitSoloBtn,
        zoomGroup,
      );

      this._viewport = createEl('div', { class: 'viewport', tabindex: '0', role: 'region', 'aria-label': 'Interactive specimen canvas' });
      this._stage = createEl('div', { class: 'stage' });
      this._slot = createEl('slot');
      this._stage.appendChild(this._slot);
      this._viewport.appendChild(this._stage);

      this._toast = createEl('div', { class: 'toast', role: 'status', 'aria-live': 'polite' });
      this._root.append(hud, this._viewport, this._toast);
    }

    _pieces() {
      return Array.from(this.querySelectorAll(':scope > [data-piece]'));
    }

    _enhancePieces() {
      const pieces = this._pieces();
      this._pillsEl.textContent = '';

      pieces.forEach((piece, idx) => {
        const id = piece.getAttribute('data-piece') || ('piece-' + (idx + 1));
        const title = piece.getAttribute('data-title') || id;
        const wAttr = Number(piece.getAttribute('data-width'));
        if (Number.isFinite(wAttr) && wAttr > 0) piece.style.width = wAttr + 'px';

        // Mount zoom-invariant label bar once
        if (!piece.querySelector(':scope > .gstack-piece-bar')) {
          const bar = createEl('div', { class: 'gstack-piece-bar' });
          bar.appendChild(createEl('span', null, title));
          const copyIdBtn = createEl('button', { class: 'gstack-piece-chip', type: 'button', title: 'Copy piece id' }, '#' + id);
          copyIdBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            copyText(id).then((ok) => this._notify(ok ? ('Copied piece: ' + id) : 'Copy failed'));
          });
          const soloBtn = createEl('button', { class: 'gstack-piece-chip', type: 'button' }, 'Solo');
          soloBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            this._applySolo(this._soloId === id ? null : id, true);
          });
          bar.append(copyIdBtn, soloBtn);
          piece.prepend(bar);
        }

        const pill = createEl('button', { class: 'btn', type: 'button' }, title);
        pill.addEventListener('click', () => this.focusPiece(id));
        this._pillsEl.appendChild(pill);

        // Enhance copyable tokens
        piece.querySelectorAll('[data-copy], [data-token]').forEach((node) => {
          if (node.dataset.gstackCopyBound) return;
          node.dataset.gstackCopyBound = '1';
          const tag = node.tagName.toUpperCase();
          if (tag !== 'BUTTON' && tag !== 'A' && tag !== 'INPUT') {
            if (!node.hasAttribute('tabindex')) node.setAttribute('tabindex', '0');
            if (!node.hasAttribute('role')) node.setAttribute('role', 'button');
          }
          const trigger = (ev) => {
            ev.stopPropagation();
            const val = node.getAttribute('data-copy') || node.getAttribute('data-token') || node.textContent || '';
            copyText(val.trim()).then((ok) => {
              if (!ok) { this._notify('Copy failed'); return; }
              node.setAttribute('data-copied', 'true');
              setTimeout(() => node.removeAttribute('data-copied'), 900);
              this._notify('Copied ' + val.trim());
            });
          };
          node.addEventListener('click', trigger);
          node.addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); trigger(ev); }
          });
        });

        // Enhance contrast badges
        piece.querySelectorAll('[data-contrast-fg][data-contrast-bg], [data-copy][data-contrast-on], [data-swatch][data-contrast-on]').forEach((node) => {
          if (node.querySelector('.gstack-contrast-badge')) return;
          const fg = node.getAttribute('data-contrast-fg') || node.getAttribute('data-copy') || node.getAttribute('data-swatch');
          const bg = node.getAttribute('data-contrast-bg') || node.getAttribute('data-contrast-on');
          const ratio = contrastRatio(fg, bg);
          if (ratio == null) return;
          const grade = wcagGrade(ratio);
          const badge = createEl(
            'span',
            { class: 'gstack-contrast-badge', 'data-wcag-grade': grade, title: 'WCAG 2.1 contrast ratio' },
            ratio.toFixed(2) + ':1 ' + grade,
          );
          node.appendChild(badge);
        });

        // Enhance live type scale samples
        piece.querySelectorAll('[data-type-sample]').forEach((node) => {
          if (!node.dataset.originalSample) node.dataset.originalSample = node.textContent || '';
          if (node.nextElementSibling && node.nextElementSibling.classList.contains('gstack-type-meta')) return;
          const cs = window.getComputedStyle(node);
          const fam = (cs.fontFamily || '').split(',')[0].replace(/['"]/g, '').trim() || 'system';
          const fs = Math.round(parseFloat(cs.fontSize) * 10) / 10;
          const lhRaw = parseFloat(cs.lineHeight);
          const lh = Number.isFinite(lhRaw) && fs > 0 ? (lhRaw / fs).toFixed(2) : 'normal';
          const meta = createEl('span', { class: 'gstack-type-meta' }, fam + ' · ' + fs + 'px/' + lh + ' · ' + cs.fontWeight);
          node.insertAdjacentElement('afterend', meta);
        });
      });
    }

    _layoutPieces() {
      const pieces = this._pieces();
      const items = pieces.map((el, idx) => {
        const wAttr = Number(el.getAttribute('data-width'));
        const ow = el.offsetWidth || 0;
        const oh = el.offsetHeight || 0;
        const rect = (!ow || !oh) && typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
        const measuredW = ow || (rect ? Math.round(rect.width / (this._zoom || 1)) : 0);
        const measuredH = oh || (rect ? Math.round(rect.height / (this._zoom || 1)) : 0);
        return {
          id: el.getAttribute('data-piece') || ('piece-' + (idx + 1)),
          width: Number.isFinite(wAttr) && wAttr > 0 ? wAttr : Math.max(320, measuredW || 480),
          height: Math.max(120, measuredH || 260),
          el,
        };
      });
      const packed = packSkyline(items, { maxRowWidth: DEFAULT_ROW_WIDTH, gap: DEFAULT_GAP, padding: DEFAULT_PAD });
      this._bounds = { width: packed.width, height: packed.height };
      this._placements.clear();
      packed.placements.forEach((p, idx) => {
        const el = items[idx].el;
        el.style.left = p.x + 'px';
        el.style.top = p.y + 'px';
        this._placements.set(p.id, p);
      });
    }

    _applySolo(id, updateUrl) {
      const pieces = this._pieces();
      const valid = id && pieces.some((p) => p.getAttribute('data-piece') === id) ? id : null;
      this._soloId = valid;
      if (this._raf) { cancelAnimationFrame(this._raf); this._raf = 0; }
      if (valid) {
        this.setAttribute('data-solo', valid);
        this._viewport.classList.add('solo');
        this._exitSoloBtn.removeAttribute('hidden');
        pieces.forEach((p) => {
          if (p.getAttribute('data-piece') === valid) p.removeAttribute('hidden');
          else p.setAttribute('hidden', '');
        });
        this._zoom = 1;
        this._stage.style.transform = '';
        this._zoomReadout.textContent = '100%';
        this.style.setProperty('--gstack-inv-zoom', '1');
      } else {
        this.removeAttribute('data-solo');
        this._viewport.classList.remove('solo');
        this._exitSoloBtn.setAttribute('hidden', '');
        pieces.forEach((p) => p.removeAttribute('hidden'));
        this._zoom = 1;
        this._stage.style.transform = '';
        this._layoutPieces();
        this.fitToView();
      }
      if (updateUrl && window.history && typeof window.history.replaceState === 'function') {
        try {
          const url = new URL(window.location.href);
          if (valid) url.searchParams.set('solo', valid);
          else url.searchParams.delete('solo');
          window.history.replaceState(null, '', url.toString());
        } catch { /* file:// or opaque origin */ }
      }
    }

    setSimState(state) {
      this._simState = state;
      this.setAttribute('data-sim-state', state);
      Object.keys(this._stateButtons).forEach((k) => {
        this._stateButtons[k].setAttribute('aria-pressed', k === state ? 'true' : 'false');
      });
      this.querySelectorAll('[data-hover-specimen], [data-state-demo]').forEach((el) => {
        el.setAttribute('data-sim-state', state);
      });
    }

    _updateTypeSamples(text) {
      this.querySelectorAll('[data-type-sample]').forEach((node) => {
        node.textContent = text ? text : (node.dataset.originalSample || '');
      });
      if (!this._soloId) this._layoutPieces();
    }

    _scheduleRender() {
      if (this._raf) return;
      this._raf = requestAnimationFrame(() => {
        this._raf = 0;
        if (this._soloId) return;
        this._stage.style.transform = 'translate3d(' + Math.round(this._tx) + 'px,' + Math.round(this._ty) + 'px,0) scale(' + this._zoom + ')';
        this._zoomReadout.textContent = Math.round(this._zoom * 100) + '%';
        this.style.setProperty('--gstack-inv-zoom', String(Math.min(2.2, Math.max(0.75, 1 / this._zoom))));
      });
    }

    setZoom(nextZoom, cx, cy) {
      if (this._soloId) return;
      const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, nextZoom));
      const rect = this._viewport.getBoundingClientRect();
      const px = cx != null ? cx - rect.left : rect.width / 2;
      const py = cy != null ? cy - rect.top : rect.height / 2;
      const worldX = (px - this._tx) / this._zoom;
      const worldY = (py - this._ty) / this._zoom;
      this._zoom = clamped;
      this._tx = px - worldX * clamped;
      this._ty = py - worldY * clamped;
      this._scheduleRender();
    }

    zoomBy(factor, cx, cy) {
      this.setZoom(this._zoom * factor, cx, cy);
    }

    fitToView() {
      if (this._soloId) return;
      const rect = this._viewport.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const sx = (rect.width - 40) / Math.max(1, this._bounds.width);
      const sy = (rect.height - 40) / Math.max(1, this._bounds.height);
      const z = Math.max(MIN_ZOOM, Math.min(1, Math.min(sx, sy)));
      this._zoom = z;
      this._tx = (rect.width - this._bounds.width * z) / 2;
      this._ty = Math.max(20, (rect.height - this._bounds.height * z) / 2);
      this._scheduleRender();
    }

    focusPiece(id) {
      if (this._soloId) { this._applySolo(id, true); return; }
      const p = this._placements.get(id);
      if (!p) return;
      const rect = this._viewport.getBoundingClientRect();
      this._zoom = Math.max(MIN_ZOOM, Math.min(1, (rect.width - 80) / Math.max(1, p.width)));
      this._tx = rect.width / 2 - (p.x + p.width / 2) * this._zoom;
      const centeredY = rect.height / 2 - (p.y + p.height / 2) * this._zoom;
      this._ty = Math.max(centeredY, 40 - p.y * this._zoom);
      this._scheduleRender();
    }

    _notify(msg) {
      this._toast.textContent = String(msg || '');
      this._toast.classList.add('show');
      if (this._toastTimer) clearTimeout(this._toastTimer);
      this._toastTimer = setTimeout(() => this._toast.classList.remove('show'), 1800);
    }

    _bindEvents() {
      this._onWheel = (ev) => {
        if (this._soloId) return;
        const target = ev.composedPath ? ev.composedPath()[0] : ev.target;
        if (!ev.ctrlKey && !ev.metaKey && canScrollElement(target, ev.deltaX, ev.deltaY, this)) return;
        ev.preventDefault();
        if (ev.ctrlKey || ev.metaKey) {
          const factor = Math.exp(-ev.deltaY * 0.008);
          this.zoomBy(factor, ev.clientX, ev.clientY);
        } else {
          this._tx -= ev.deltaX;
          this._ty -= ev.deltaY;
          this._scheduleRender();
        }
      };

      this._onPointerDown = (ev) => {
        if (this._soloId) return;
        const middle = ev.button === 1;
        const primaryOnCanvas = ev.button === 0 && (this._spaceDown || ev.target === this._viewport || ev.target === this._stage);
        if (!middle && !primaryOnCanvas) return;
        ev.preventDefault();
        this._dragging = true;
        this._dragStart = { x: ev.clientX, y: ev.clientY, tx: this._tx, ty: this._ty };
        this._viewport.classList.add('panning');
        if (this._viewport.setPointerCapture) this._viewport.setPointerCapture(ev.pointerId);
      };

      this._onPointerMove = (ev) => {
        if (!this._dragging || !this._dragStart) return;
        this._tx = this._dragStart.tx + (ev.clientX - this._dragStart.x);
        this._ty = this._dragStart.ty + (ev.clientY - this._dragStart.y);
        this._scheduleRender();
      };

      this._onPointerUp = (ev) => {
        if (!this._dragging) return;
        this._dragging = false;
        this._dragStart = null;
        this._viewport.classList.remove('panning');
        if (this._viewport.releasePointerCapture && this._viewport.hasPointerCapture && this._viewport.hasPointerCapture(ev.pointerId)) {
          this._viewport.releasePointerCapture(ev.pointerId);
        }
      };

      this._onKeyDown = (ev) => {
        if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
        if (isTypingTarget(ev.composedPath ? ev.composedPath()[0] : ev.target)) return;
        if (ev.code === 'Space') { this._spaceDown = true; return; }
        if (ev.key === 'Escape' && this._soloId) { this._applySolo(null, true); return; }
        if (ev.key === '+' || ev.key === '=') { ev.preventDefault(); this.zoomBy(1.2); }
        else if (ev.key === '-') { ev.preventDefault(); this.zoomBy(1 / 1.2); }
        else if (ev.key === '0') { ev.preventDefault(); this.setZoom(1); }
        else if (ev.key === 'f' || ev.key === 'F') { ev.preventDefault(); this.fitToView(); }
      };

      this._onKeyUp = (ev) => {
        if (ev.code === 'Space') this._spaceDown = false;
      };

      this._viewport.addEventListener('wheel', this._onWheel, { passive: false });
      this._viewport.addEventListener('pointerdown', this._onPointerDown);
      this._viewport.addEventListener('pointermove', this._onPointerMove);
      this._viewport.addEventListener('pointerup', this._onPointerUp);
      this._viewport.addEventListener('pointercancel', this._onPointerUp);
      window.addEventListener('keydown', this._onKeyDown);
      window.addEventListener('keyup', this._onKeyUp);
    }

    _unbindEvents() {
      if (!this._viewport) return;
      this._viewport.removeEventListener('wheel', this._onWheel);
      this._viewport.removeEventListener('pointerdown', this._onPointerDown);
      this._viewport.removeEventListener('pointermove', this._onPointerMove);
      this._viewport.removeEventListener('pointerup', this._onPointerUp);
      this._viewport.removeEventListener('pointercancel', this._onPointerUp);
      window.removeEventListener('keydown', this._onKeyDown);
      window.removeEventListener('keyup', this._onKeyUp);
    }
  }

  customElements.define(TAG, TasteCanvasElement);
})();
