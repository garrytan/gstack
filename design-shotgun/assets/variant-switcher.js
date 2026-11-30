// gstack-variant-switcher: dev-only chrome for comparing working UI variants on one page.
// Scratch file. /design-shotgun deletes it, and the route that loads it, on promote or abandon.
// Zero dependencies. Usage (place the element after the variants it controls):
//   <section data-variant="V1" data-variant-name="Popover">...</section>
//   <section data-variant="V2" data-variant-name="Sheet">...</section>
//   <gstack-variant-switcher choice-id="share-menu-7k2m"></gstack-variant-switcher>
// Attributes: choice-id (required for picking), placement="top", param (URL key, default
// "variant"), item-attr (default "data-variant"), picker="off" (no pick bar), blind.
// Copied line: "<choice-id>: V2 (note)", or "<choice-id>: 1:V2 2:V1" with data-slot groups.
(() => {
  const TAG = 'gstack-variant-switcher';
  if (typeof customElements === 'undefined' || customElements.get(TAG)) return;
  const ID_RE = /^[A-Za-z0-9_-]{1,24}$/;
  const CHOICE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*-[a-z0-9]{4}$/;
  const COMPOSITE = '[role=listbox],[role=menu],[role=menubar],[role=tablist],[role=radiogroup],[role=grid],[role=tree],[role=treegrid],[role=slider],[role=spinbutton],[role=combobox],[role=toolbar],input[type=radio],input[type=range],audio[controls],video[controls]';
  const NOT_TEXT = /^(button|submit|reset|checkbox|radio|range|color|file|image)$/i;
  const CSS = ':host{all:initial;display:block}' +
    '*{box-sizing:border-box}' +
    '.bar{position:fixed;left:0;right:0;bottom:0;z-index:2147483647;max-height:50vh;overflow:auto;padding:8px;background:#fafafa;color:#18181b;border-top:1px solid #d4d4d8;font:14px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;text-align:left}' +
    ':host([placement=top]) .bar{top:0;bottom:auto;border-top:0;border-bottom:1px solid #d4d4d8}' +
    '.row{display:flex;flex-wrap:wrap;align-items:center;gap:6px;max-width:100%}.row+.row{margin-top:6px}' +
    '.group{display:flex;flex-wrap:wrap;gap:6px;min-width:0}' +
    'button,input{font:inherit;color:inherit;min-height:44px;border-radius:8px;border:1px solid #a1a1aa;background:#fff;margin:0}' +
    'button{min-width:44px;padding:0 12px;cursor:pointer;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
    'button[aria-pressed=true]{background:#18181b;color:#fff;border-color:#18181b}' +
    'button:disabled{opacity:.45;cursor:not-allowed}' +
    'input{padding:0 10px;min-width:0}.note{flex:1 1 10em}.line{flex:2 1 14em;background:#f4f4f5;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}' +
    ':focus-visible{outline:3px solid #2563eb;outline-offset:2px}' +
    '.hint,.status{margin:6px 0 0;font-size:12px;color:#52525b}.status:empty{display:none}.err{color:#b91c1c}' +
    '.flash{animation:gvs-flash .4s ease-out}' +
    '@keyframes gvs-flash{from{box-shadow:0 0 0 6px rgba(37,99,235,.45)}to{box-shadow:0 0 0 0 rgba(37,99,235,0)}}' +
    '@media (prefers-reduced-motion:reduce){.flash{animation:none}}';

  function isTyping(t) {
    if (!t || t.nodeType !== 1) return false;
    if (t.isContentEditable || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT') return true;
    return t.tagName === 'INPUT' && !NOT_TEXT.test(t.type || 'text');
  }
  function cleanNote(s) {
    return String(s || '').replace(/[\r\n()]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  }
  function el(tag, attrs, text) {
    const n = document.createElement(tag);
    for (const k in attrs || {}) n.setAttribute(k, attrs[k]);
    if (text != null) n.textContent = text;
    return n;
  }

  class VariantSwitcher extends HTMLElement {
    connectedCallback() {
      if (!this._root) {
        this._root = this.attachShadow({ mode: 'open' });
        this._painted = false;
        this._display = new WeakMap();
        const style = el('style'); style.textContent = CSS;
        this._bar = el('div', { class: 'bar', part: 'bar', role: 'region', 'aria-label': 'Design variants' });
        this._root.append(style, this._bar);
        this._onKey = (e) => this._key(e);
        const ready = () => { this._init(); this._watch(); requestAnimationFrame(() => requestAnimationFrame(() => { this._painted = true; })); };
        if (document.querySelector('[' + this._attr() + ']')) ready(); else requestAnimationFrame(ready);
        if (typeof ResizeObserver !== 'undefined') this._ro = new ResizeObserver(() => this._fit());
      }
      document.addEventListener('keydown', this._onKey);
      if (this._ro) this._ro.observe(this._bar);
    }
    disconnectedCallback() {
      document.removeEventListener('keydown', this._onKey);
      if (this._ro) this._ro.disconnect();
      if (this._mo) { this._mo.disconnect(); this._mo = null; }
    }
    _fit() {
      const h = this._bar.offsetHeight + 'px';
      if (this.getAttribute('placement') === 'top') { this.style.height = '0px'; document.body.style.setProperty('padding-top', h); } else this.style.height = h;
    }
    _watch() {
      if (typeof MutationObserver === 'undefined') return;
      const sel = '[' + this._attr() + ']';
      let count = document.querySelectorAll(sel).length;
      this._mo = new MutationObserver(() => {
        const c = document.querySelectorAll(sel).length;
        if (c === count || this._slots.some((s) => s.picked)) return;
        count = c;
        this._init();
      });
      this._mo.observe(document.documentElement, { childList: true, subtree: true });
      setTimeout(() => { if (this._mo) { this._mo.disconnect(); this._mo = null; } }, 10000);
    }
    _attr() { return this.getAttribute('item-attr') || 'data-variant'; }
    _param() { return this.getAttribute('param') || 'variant'; }
    _picker() { return this.getAttribute('picker') !== 'off'; }

    _init() {
      const attr = this._attr();
      const slots = [];
      const bySlot = new Map();
      const nodes = Array.from(document.querySelectorAll('[' + attr + ']'));
      const slotted = nodes.some((n) => n.hasAttribute('data-slot'));
      for (const n of nodes) {
        const id = n.getAttribute(attr);
        const key = slotted ? n.getAttribute('data-slot') : null;
        if (!ID_RE.test(id || '') || (slotted && !ID_RE.test(key || ''))) { console.warn('[' + TAG + '] skipped an element with an invalid ' + attr + ' or data-slot:', n); continue; }
        if (!bySlot.has(key)) { const s = { key, items: [], active: 0, picked: null }; bySlot.set(key, s); slots.push(s); }
        const s = bySlot.get(key);
        if (s.items.some((i) => i.id === id)) { console.warn('[' + TAG + '] duplicate variant id "' + id + '" skipped'); continue; }
        s.items.push({ id, name: n.getAttribute(attr + '-name') || '', el: n });
      }
      if (this.hasAttribute('blind')) for (const s of slots) {
        for (let i = s.items.length - 1; i > 0; i--) {
          const r = new Uint32Array(1); crypto.getRandomValues(r);
          const j = r[0] % (i + 1); [s.items[i], s.items[j]] = [s.items[j], s.items[i]];
        }
      }
      this._slots = slots;
      this._slot = 0;
      this._fromUrl();
      this._render();
      for (const s of slots) this._show(s);
    }

    _fromUrl() {
      const raw = new URLSearchParams(location.search).get(this._param());
      if (raw == null) return;
      let bad = false;
      const single = this._slots.length === 1 && this._slots[0].key === null;
      for (const part of raw.split(',')) {
        const [k, v] = single ? [null, part] : part.split(':');
        const s = this._slots.find((x) => x.key === k);
        const idx = s ? s.items.findIndex((i) => i.id === v) : -1;
        if (idx < 0) bad = true; else s.active = idx;
      }
      if (bad) {
        const valid = this._slots.map((s) => s.items.map((i) => (s.key === null ? '' : s.key + ':') + i.id).join(', ')).join('; ');
        console.warn('[' + TAG + '] unknown ' + this._param() + '="' + raw + '"; showing the first variant. Valid ids: ' + valid);
        this._writeUrl();
      }
    }
    _writeUrl() {
      const u = new URL(location.href);
      const single = this._slots.length === 1 && this._slots[0].key === null;
      u.searchParams.set(this._param(), this._slots.map((s) => (single ? '' : s.key + ':') + s.items[s.active].id).join(','));
      history.replaceState(history.state, '', u);
    }

    _show(s) {
      s.items.forEach((item, i) => {
        const n = item.el;
        if (!this._display.has(n)) this._display.set(n, n.style.getPropertyValue('display'));
        if (i === s.active) {
          n.hidden = false;
          const orig = this._display.get(n);
          if (orig) n.style.setProperty('display', orig); else n.style.removeProperty('display');
        } else {
          for (const d of n.querySelectorAll('dialog[open]')) d.close();
          if (n.matches('dialog[open]')) n.close();
          if (typeof HTMLElement.prototype.hidePopover === 'function') for (const p of n.querySelectorAll(':popover-open')) p.hidePopover();
          n.hidden = true;
          n.style.setProperty('display', 'none', 'important');
        }
      });
    }

    _select(idx, s = this._slots[this._slot]) {
      if (!s || idx < 0 || idx >= s.items.length) return;
      const same = s.active === idx;
      s.active = idx;
      this._show(s);
      this._writeUrl();
      this._render();
      if (!same) {
        this.dispatchEvent(new CustomEvent('gstack-variant-change', { bubbles: true, composed: true, detail: { slot: s.key, id: s.items[idx].id } }));
        this._flash();
      }
    }
    _flash() {
      if (!this._painted || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      const b = this._root.querySelector('.variants button[aria-pressed=true]');
      if (!b) return;
      b.classList.add('flash');
      b.addEventListener('animationend', () => b.classList.remove('flash'), { once: true });
    }
    _replay() {
      const s = this._slots[this._slot];
      const n = s && s.items[s.active].el;
      if (!n) return;
      n.style.setProperty('display', 'none', 'important');
      void n.offsetWidth;
      this._show(s);
      this.dispatchEvent(new CustomEvent('gstack-variant-replay', { bubbles: true, composed: true, detail: { slot: s.key, id: s.items[s.active].id } }));
    }
    _pick() {
      const s = this._slots[this._slot];
      if (!s || !CHOICE_RE.test(this.getAttribute('choice-id') || '')) return;
      s.picked = s.items[s.active].id;
      this._render();
    }

    _line() {
      if (!CHOICE_RE.test(this.getAttribute('choice-id') || '') || this._slots.some((s) => !s.picked)) return '';
      const single = this._slots.length === 1 && this._slots[0].key === null;
      const body = this._slots.map((s) => (single ? '' : s.key + ':') + s.picked).join(' ');
      const note = cleanNote(this._note ? this._note.value : '');
      return this.getAttribute('choice-id') + ': ' + body + (note ? ' (' + note + ')' : '');
    }

    _render() {
      const keepFocus = this._root.activeElement && this._root.activeElement.dataset.focusKey;
      const noteVal = this._note ? this._note.value : '';
      this._bar.textContent = '';
      const slots = this._slots;
      if (!slots.length) {
        this._bar.append(el('p', { class: 'status err', role: 'status' }, 'No [' + this._attr() + '] elements found on this page.'));
        console.error('[' + TAG + '] no [' + this._attr() + '] elements found');
        return;
      }
      const blind = this.hasAttribute('blind');
      const row = el('div', { class: 'row' });
      if (slots.length > 1 || slots[0].key !== null) {
        const tabs = el('div', { class: 'group slots', role: 'group', 'aria-label': 'Slots' });
        slots.forEach((s, i) => {
          const b = el('button', { type: 'button', 'aria-pressed': String(i === this._slot), 'data-focus-key': 'slot-' + i, 'aria-label': 'Slot ' + s.key + (s.picked ? ', picked ' + s.picked : '') }, s.key + (s.picked ? ' \u2713' : ''));
          b.addEventListener('click', () => { this._slot = i; this._render(); });
          tabs.append(b);
        });
        row.append(tabs);
      }
      const s = slots[this._slot];
      const group = el('div', { class: 'group variants', role: 'group', 'aria-label': 'Variants' + (s.key === null ? '' : ' for slot ' + s.key) });
      s.items.forEach((item, i) => {
        const label = blind ? 'Option ' + (i + 1) : item.id + (item.name ? ' ' + item.name : '');
        const picked = s.picked === item.id;
        const b = el('button', {
          type: 'button', 'aria-pressed': String(i === s.active), 'data-focus-key': 'v-' + i, title: label,
          'aria-label': label + ', ' + (i + 1) + ' of ' + s.items.length + (picked ? ', picked' : ''),
        }, label + (picked ? ' \u2713' : ''));
        b.addEventListener('click', () => { if (s.active === i && this._picker()) this._pick(); else this._select(i, s); });
        group.append(b);
      });
      row.append(group);
      const picker = this._picker();
      const validId = CHOICE_RE.test(this.getAttribute('choice-id') || '');
      if (picker) {
        const pick = el('button', { type: 'button', class: 'pick', 'data-focus-key': 'pick' }, 'Pick this one');
        pick.disabled = !validId;
        pick.addEventListener('click', () => this._pick());
        row.append(pick);
      }
      this._bar.append(row);
      if (picker) {
        const paste = el('div', { class: 'row' });
        this._note = el('input', { class: 'note', type: 'text', maxlength: '120', 'aria-label': 'Optional note', placeholder: 'Optional note, e.g. use V3 header', 'data-focus-key': 'note' });
        this._note.value = noteVal;
        this._lineBox = el('input', { class: 'line', type: 'text', readonly: '', 'aria-label': 'Choice to paste back', placeholder: slots.length > 1 ? 'Pick a version in every slot to fill this line' : 'Pick a version to fill this line', 'data-focus-key': 'line' });
        const line = validId ? this._line() : '';
        this._lineBox.value = line;
        const copy = el('button', { type: 'button', class: 'copy', 'data-focus-key': 'copy' }, 'Copy choice');
        copy.disabled = !line;
        this._note.addEventListener('input', () => { const l = this._line(); this._lineBox.value = l; copy.disabled = !l; });
        copy.addEventListener('click', () => this._copy());
        paste.append(this._note, this._lineBox, copy);
        this._bar.append(paste);
      }
      const n = s.items.length;
      this._bar.append(el('p', { class: 'hint' }, 'Keys 1\u2013' + n + ' or \u2190 \u2192 switch, R replays' + (picker ? '. Pick one, then Copy choice and paste the line back.' : '.')));
      this._status = el('p', { class: 'status', role: 'status', 'aria-live': 'polite' });
      if (picker && !validId) {
        this._status.classList.add('err');
        this._status.textContent = 'This page has no valid choice-id, so a pick cannot be copied. Ask for a new page.';
        console.error('[' + TAG + '] choice-id must look like "share-menu-7k2m" (slug plus 4 characters)');
      }
      this._bar.append(this._status);
      if (keepFocus) { const f = this._root.querySelector('[data-focus-key="' + keepFocus + '"]'); if (f) f.focus(); }
    }

    async _copy() {
      const text = this._lineBox.value;
      if (!text) return;
      const done = 'Copied. Paste it back in the chat.';
      try {
        if (!navigator.clipboard || !window.isSecureContext) throw new Error('clipboard unavailable');
        await navigator.clipboard.writeText(text);
        this._status.textContent = done;
      } catch {
        this._lineBox.focus();
        this._lineBox.select();
        let ok = false;
        try { ok = document.execCommand('copy'); } catch { ok = false; }
        this._lineBox.select();
        this._status.textContent = ok ? done : 'Selected. Press Ctrl+C (\u2318C on a Mac) to copy.';
      }
    }

    _key(e) {
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      if (document.querySelector(TAG) !== this || !this._slots || !this._slots.length) return;
      const t = e.composedPath()[0];
      if (isTyping(t)) return;
      const s = this._slots[this._slot];
      if (/^[1-9]$/.test(e.key)) {
        const i = Number(e.key) - 1;
        if (i < s.items.length) { e.preventDefault(); this._select(i, s); }
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        if (!e.composedPath().includes(this) && t && t.closest && t.closest(COMPOSITE)) return;
        e.preventDefault();
        const n = s.items.length;
        this._select((s.active + (e.key === 'ArrowRight' ? 1 : n - 1)) % n, s);
      } else if (e.key === 'r' || e.key === 'R') {
        e.preventDefault();
        this._replay();
      }
    }
  }
  customElements.define(TAG, VariantSwitcher);
})();
