/**
 * Static interactive-control and hydration extractor for the redesign-kept
 * guard (lib/design-lint/redesign-kept.ts). Parses HTML and component files
 * (.jsx .tsx .vue .svelte .astro) via lib/design-lint/html.ts with zero
 * third-party dependencies.
 */
import { getAttr, hasAttr, innerOf, parseDoc, plainText, treeOf, type Doc, type Tag } from './html';

export type ControlKind = 'form' | 'submit' | 'button' | 'nav-link' | 'link' | 'input';

export interface ControlOutcome {
  href?: string;
  action?: string;
  method?: string;
  handler?: string;
  fields?: string[];
  formRef?: string;
  inputType?: string;
  nameValue?: string;
  target?: string;
  stableId?: string;
  entityKey?: string;
  explicitWire?: boolean;
}

export interface ControlRecord {
  index: number;
  line: number;
  kind: ControlKind;
  label: string;
  rawLabel: string;
  landmark: string;
  context: string;
  outcome: ControlOutcome;
  operational: boolean;
  brokenReason?: string;
}

export interface PageSnapshot {
  source: string;
  pageOrigin?: string;
  controls: ControlRecord[];
  visibleTextLen: number;
  hasEmptyMountShell: boolean;
  hasLoadingPlaceholder: boolean;
  ariaBusy: boolean;
}

const SKIP_CONTAINERS = new Set(['script', 'style', 'noscript', 'template', 'head', 'title']);
const LANDMARKS = new Set(['nav', 'header', 'footer', 'aside', 'main', 'form', 'dialog', 'section', 'article']);
const ROW_CONTAINERS = new Set(['tr', 'li', 'article', 'fieldset']);
const MOUNT_ID_RE = /^(?:root|app|__next|__nuxt|svelte|sveltekit|mount|main-app|app-root|react-root)$/i;
const LOADING_TEXT_RE = /^(?:loading|please\s+wait|initializing|starting|fetching|redirecting|enable\s+javascript|you\s+need\s+to\s+enable\s+javascript(?:\s+to\s+run\s+this\s+app)?)[.\s!…]*$/i;
const DEAD_HREF_RE = /^(?:#!?|javascript:.*)$/i;
const ROW_CLASS_RE = /\b(?:row|item|card|plan|tier|order|user|member|product|entry|tile)\b/i;
const SKIP_LINK_RE = /^skip\s+to\s+(?:main|content|navigation)/i;
const EMPTY_INPUT_TYPES = new Set(['hidden', 'submit', 'button', 'reset', 'image']);
const ENTER_INPUT_TYPES = new Set(['text', 'search', 'email', 'url', 'tel', 'number', 'password']);

export const normText = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();

export function originOf(url: string | null | undefined): string | undefined {
  if (!url || !/^https?:\/\//i.test(url.trim())) return undefined;
  try { return new URL(url.trim()).origin.toLowerCase(); } catch { return undefined; }
}

/**
 * Normalize a link or form destination while preserving URL semantics:
 * - Resolves relative URLs against baseOrigin (or a synthetic local base).
 * - Preserves protocol-relative URLs (//host/path) as external host destinations.
 * - Strips origin ONLY when the URL is relative, matches baseOrigin, or is loopback.
 * - Lowercases scheme and host only; keeps path, query keys/values, and hash case-sensitive.
 */
export function normalizeHref(raw: string | null | undefined, baseOrigin?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || DEAD_HREF_RE.test(trimmed)) return null;
  if (/^(?:mailto|tel):/i.test(trimmed)) {
    const colon = trimmed.indexOf(':');
    return trimmed.slice(0, colon).toLowerCase() + trimmed.slice(colon);
  }
  if (trimmed.startsWith('#')) return trimmed;
  try {
    const isProtoRel = trimmed.startsWith('//');
    const isAbs = /^https?:\/\//i.test(trimmed) || isProtoRel;
    const base = baseOrigin && /^https?:\/\//i.test(baseOrigin) ? baseOrigin : 'http://local.gstack';
    const candidate = isProtoRel ? `${new URL(base).protocol}${trimmed}` : trimmed;
    const u = new URL(candidate, base);
    const cleanPath = u.pathname.replace(/\/+$/, '') || '/';
    const keptParams: string[] = [];
    u.searchParams.forEach((v, k) => {
      if (!/^utm_/i.test(k)) keptParams.push(`${k}=${v}`);
    });
    keptParams.sort();
    const qs = keptParams.length ? `?${keptParams.join('&')}` : '';
    const hash = u.hash || '';
    const host = u.host.toLowerCase();
    const baseHost = new URL(base).host.toLowerCase();
    const isLoopback = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?$/i.test(host);
    const sameOrigin = !isAbs || (baseOrigin ? u.origin.toLowerCase() === baseOrigin.toLowerCase() : host === baseHost) || isLoopback;
    if (!sameOrigin) return `${host}${cleanPath}${qs}${hash}`;
    return `${cleanPath}${qs}${hash}`;
  } catch {
    return trimmed.replace(/^\.\//, '/').replace(/\/+$/, '') || '/';
  }
}

function normalizeHandler(raw: string | null | undefined): { handler?: string; entityKey?: string } {
  if (!raw) return {};
  const cleaned = raw.trim().replace(/\s+/g, ' ');
  if (!cleaned) return {};
  const m = /\(\s*['"]?([a-zA-Z0-9_-]+)['"]?\s*\)/.exec(cleaned);
  return { handler: cleaned.slice(0, 80), entityKey: m ? m[1].toLowerCase() : undefined };
}

function isHiddenOrInert(doc: Doc, parent: ArrayLike<number>, idx: number): boolean {
  for (let cur = idx; cur >= 0; cur = parent[cur]) {
    const t = doc.tags[cur];
    if (t.name === 'template') {
      if (doc.kind === 'vue' && parent[cur] < 0) continue;
      return true;
    }
    if (SKIP_CONTAINERS.has(t.name)) return true;
    if (hasAttr(t.attrs, 'hidden') || hasAttr(t.attrs, 'inert')) return true;
    if ((getAttr(t.attrs, 'aria-hidden') ?? '').trim().toLowerCase() === 'true') return true;
    if (t.name === 'dialog' && !hasAttr(t.attrs, 'open')) return true;
    const style = (getAttr(t.attrs, 'style') ?? '').toLowerCase();
    if (/\bdisplay\s*:\s*none\b|\bvisibility\s*:\s*hidden\b/.test(style)) return true;
  }
  return false;
}

function rawTagOpen(doc: Doc, t: Tag): string {
  return doc.kind !== 'html' ? doc.raw.slice(t.pos, t.end) : '';
}

function hasFrameworkHandler(doc: Doc, t: Tag, kind: 'click' | 'submit'): string | null {
  const htmlAttr = getAttr(t.attrs, kind === 'click' ? 'onclick' : 'onsubmit');
  if (htmlAttr && htmlAttr.trim()) return htmlAttr.trim();
  const raw = rawTagOpen(doc, t);
  if (!raw) return null;
  const re = kind === 'click'
    ? /(?:^|\s)(?:onClick|@click|v-on:click|on:click)(?:\.[a-z]+)*\s*=\s*(?:\{([^}]*)\}|"([^"]*)"|'([^']*)')/i
    : /(?:^|\s)(?:onSubmit|@submit|v-on:submit|on:submit)(?:\.[a-z]+)*\s*=\s*(?:\{([^}]*)\}|"([^"]*)"|'([^']*)')/i;
  const m = re.exec(raw);
  return m ? ((m[1] ?? m[2] ?? m[3] ?? 'handler').trim() || 'handler') : null;
}

function isDisabledAttr(doc: Doc, t: Tag): boolean {
  if (hasAttr(t.attrs, 'disabled')) {
    const v = getAttr(t.attrs, 'disabled')?.trim().toLowerCase();
    if (v !== 'false') return true;
  }
  if ((getAttr(t.attrs, 'aria-disabled') ?? '').trim().toLowerCase() === 'true') return true;
  const raw = rawTagOpen(doc, t);
  return !!(raw && /(?:^|\s)disabled\s*=\s*\{\s*true\s*\}/.test(raw));
}

function isDisabledByFieldset(doc: Doc, parent: ArrayLike<number>, idx: number): boolean {
  let insideLegend = false;
  for (let p = parent[idx]; p >= 0; p = parent[p]) {
    const t = doc.tags[p];
    if (t.name === 'legend') insideLegend = true;
    if (t.name === 'fieldset' && !insideLegend && isDisabledAttr(doc, t)) return true;
    if (t.name === 'fieldset') insideLegend = false;
  }
  return false;
}

function isDisabledControl(doc: Doc, parent: ArrayLike<number>, idx: number): boolean {
  return isDisabledAttr(doc, doc.tags[idx]) || isDisabledByFieldset(doc, parent, idx);
}

interface StepDirection { group: 'qty' | 'page' | 'zoom'; side: 'a' | 'b' }

const STEP_GROUP_EXCLUDE = new Set(['body', 'html', 'main', 'form', 'table', 'tbody', 'section', 'article']);
const DYNAMIC_DISABLED_RE = /\.\s*(?:disabled\s*=(?!=)(?!\s*(?:true\b|['"]true['"]))|(?:remove|toggle)Attribute\s*\(\s*['"](?:aria-)?disabled['"]|setAttribute\s*\(\s*['"]aria-disabled['"]\s*,(?!\s*['"]true['"])|ariaDisabled\s*=(?!=)(?!\s*['"]true['"]))/gi;
const GENERIC_BTN_CLASS = new Set(['btn', 'button', 'control', 'ctl', 'icon', 'disabled', 'active', 'primary', 'secondary', 'ghost', 'outline', 'small', 'large', 'sm', 'md', 'lg', 'xs', 'xl']);
const GENERIC_VAR_RE = /^(?:el|elem|element|btn|button|b|ctrl|control|item|node|target|cur|current|e|t)$/i;

interface DisabledWrite { target: string | null; ident: string | null; isThis: boolean }

function parseDynamicDisabledWrites(scriptText: string): DisabledWrite[] {
  const varTargets = new Map<string, string>();
  for (const m of scriptText.matchAll(/(?:const|let|var)\s+([a-zA-Z_$][\w$]*)\s*=\s*[^;\n]*?(?:getElementById\(\s*['"]([^'"]+)['"]\)|querySelector(?:All)?\(\s*['"]([^'"]+)['"]\))/g)) {
    const v = m[1];
    const tgt = (m[2] || m[3] || '').trim().toLowerCase();
    if (v && tgt) varTargets.set(v, tgt);
  }
  const out: DisabledWrite[] = [];
  DYNAMIC_DISABLED_RE.lastIndex = 0;
  for (let m = DYNAMIC_DISABLED_RE.exec(scriptText); m; m = DYNAMIC_DISABLED_RE.exec(scriptText)) {
    const before = scriptText.slice(Math.max(0, m.index - 180), m.index);
    const expr = before.split(/[;{}\r\n,?:]|&&|\|\|/).pop()?.trim() ?? '';
    const direct = /(?:getElementById\(\s*['"]([^'"]+)['"]\)|querySelector(?:All)?\(\s*['"]([^'"]+)['"]\))\s*$/.exec(expr);
    if (direct) {
      out.push({ target: (direct[1] || direct[2] || '').trim().toLowerCase(), ident: null, isThis: false });
      continue;
    }
    const idMatch = /([a-zA-Z_$][\w$]*)(?:\s*\[[^\]]*\])?\s*$/.exec(expr);
    const ident = idMatch ? idMatch[1] : null;
    if (ident === 'this') {
      out.push({ target: null, ident: 'this', isThis: true });
    } else if (ident && varTargets.has(ident)) {
      out.push({ target: varTargets.get(ident)!, ident, isThis: false });
    } else {
      out.push({ target: null, ident, isThis: false });
    }
  }
  return out;
}

function tokensForTag(attrs: string, excludeGenericClass: boolean): string[] {
  const out: string[] = [];
  for (const k of ['id', 'data-action', 'data-testid', 'aria-controls', 'name']) {
    const v = getAttr(attrs, k)?.trim().toLowerCase();
    if (v) out.push(v);
  }
  const cls = getAttr(attrs, 'class')?.trim().toLowerCase() ?? '';
  for (const c of cls.split(/\s+/).filter(Boolean)) {
    if (!excludeGenericClass || !GENERIC_BTN_CLASS.has(c)) out.push(c);
  }
  return out;
}

function targetMatchesTokens(target: string, ctrlTokens: string[], groupTokens: string[]): boolean {
  const clean = target.replace(/^[#.]/, '');
  if (ctrlTokens.some((tok) => tok === clean || target.includes('#' + tok) || target.includes('.' + tok) || target.includes(tok))) return true;
  if (groupTokens.some((tok) => tok === clean || target.includes(tok))) return true;
  return false;
}

function scriptTogglesControl(
  writes: DisabledWrite[],
  scriptText: string,
  ownOnclick: string,
  ctrlTokens: string[],
  groupTokens: string[],
): boolean {
  if (ownOnclick) {
    DYNAMIC_DISABLED_RE.lastIndex = 0;
    if (DYNAMIC_DISABLED_RE.test(ownOnclick)) return true;
  }
  const lowerScript = scriptText.toLowerCase();
  const controlReferenced = ctrlTokens.some((tok) => tok.length >= 2 && lowerScript.includes(tok))
    || groupTokens.some((tok) => tok.length >= 3 && lowerScript.includes(tok));
  for (const w of writes) {
    if (w.isThis) continue;
    if (w.target) {
      if (targetMatchesTokens(w.target, ctrlTokens, groupTokens)) return true;
      continue;
    }
    if (!w.ident) continue;
    const identLower = w.ident.toLowerCase();
    if (ctrlTokens.some((tok) => tok.length >= 3 && (identLower.includes(tok.replace(/[^a-z0-9]/g, '')) || tok.replace(/[^a-z0-9]/g, '').includes(identLower)))) return true;
    if (controlReferenced && GENERIC_VAR_RE.test(w.ident)) return true;
  }
  return false;
}

function stepDirectionOf(rawLabel: string, hintText: string): StepDirection | null {
  const sym = rawLabel.trim();
  if (/^[-\u2212\u2013]$/.test(sym)) return { group: 'qty', side: 'a' };
  if (/^[+]$/.test(sym)) return { group: 'qty', side: 'b' };
  if (/^(?:[<\u2039\u00ab\u2190\u25c0]|prev\.?)$/i.test(sym)) return { group: 'page', side: 'a' };
  if (/^(?:[>\u203a\u00bb\u2192\u25b6]|next)$/i.test(sym)) return { group: 'page', side: 'b' };
  const combined = (rawLabel + ' ' + hintText).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  const toks = new Set(combined.split(/[^a-z0-9]+/).filter(Boolean));
  const hitQtyA = toks.has('dec') || toks.has('decr') || toks.has('decrement') || toks.has('decrease') || toks.has('minus') || toks.has('subtract') || toks.has('less') || toks.has('fewer') || /\bstep[-_\s]?down\b/.test(combined);
  const hitQtyB = toks.has('inc') || toks.has('incr') || toks.has('increment') || toks.has('increase') || toks.has('plus') || toks.has('more') || /\bstep[-_\s]?up\b/.test(combined);
  if (hitQtyA !== hitQtyB) return { group: 'qty', side: hitQtyA ? 'a' : 'b' };
  const hitPageA = toks.has('prev') || toks.has('previous') || toks.has('first') || toks.has('older') || toks.has('earlier') || toks.has('back');
  const hitPageB = toks.has('next') || toks.has('last') || toks.has('newer') || toks.has('forward');
  if (hitPageA !== hitPageB) return { group: 'page', side: hitPageA ? 'a' : 'b' };
  const hitZoomA = /\bzoom[-_\s]?out\b/.test(combined);
  const hitZoomB = /\bzoom[-_\s]?in\b/.test(combined);
  if (hitZoomA !== hitZoomB) return { group: 'zoom', side: hitZoomA ? 'a' : 'b' };
  return null;
}

function stepperGroupRoot(doc: Doc, parent: ArrayLike<number>, idx: number): number {
  let p = parent[idx];
  if (p < 0) return -1;
  if (doc.tags[p].name === 'li' && parent[p] >= 0) p = parent[p];
  return STEP_GROUP_EXCLUDE.has(doc.tags[p].name) ? -1 : p;
}

function stripAriaHidden(html: string): string {
  return html.replace(/<([a-z][a-z0-9-]*)\b[^>]*\baria-hidden\s*=\s*(?:"true"|'true'|true)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
}

function visibleInnerLabel(doc: Doc, idx: number): string {
  const inn = innerOf(doc, idx);
  if (!inn) return '';
  const visible = plainText(stripAriaHidden(inn.inner)).trim();
  if (visible) return visible;
  const alt = /<img\b[^>]*\balt\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(inn.inner);
  if (alt) return (alt[1] ?? alt[2] ?? '').trim();
  const svgTitle = /<title\b[^>]*>([^<]+)<\/title>/i.exec(inn.inner);
  return svgTitle ? svgTitle[1].trim() : '';
}

interface StaticIndexes {
  idText: Map<string, string>;
  labelFor: Map<string, string>;
  scriptBoundIds: Set<string>;
  hasExternalScript: boolean;
  scriptText: string;
  disabledWrites: DisabledWrite[];
  baseOrigin?: string;
}

function buildStaticIndexes(doc: Doc, parent: ArrayLike<number>, explicitOrigin?: string): StaticIndexes {
  const idText = new Map<string, string>();
  const labelFor = new Map<string, string>();
  let baseOrigin = explicitOrigin;
  let hasExternalScript = false;
  let inlineHandlers = '';
  for (let i = 0; i < doc.tags.length; i++) {
    const t = doc.tags[i];
    if (t.close) continue;
    if (t.name === 'script' && getAttr(t.attrs, 'src')?.trim()) {
      hasExternalScript = true;
    }
    if (t.name === 'base' && !baseOrigin) {
      baseOrigin = originOf(getAttr(t.attrs, 'href'));
    }
    const oc = getAttr(t.attrs, 'onclick');
    if (oc) inlineHandlers += oc + '\n';
    if (isHiddenOrInert(doc, parent, i)) continue;
    const id = getAttr(t.attrs, 'id')?.trim();
    if (id && !idText.has(id)) {
      const txt = visibleInnerLabel(doc, i);
      if (txt) idText.set(id, txt);
    }
    if (t.name === 'label') {
      const f = getAttr(t.attrs, 'for')?.trim();
      if (f) {
        const txt = visibleInnerLabel(doc, i);
        if (txt) labelFor.set(f, txt);
      }
    }
  }
  const scriptText = (doc.scripts || '') + '\n' + inlineHandlers;
  const scriptBoundIds = new Set<string>();
  for (const m of scriptText.matchAll(/(?:getElementById\(\s*['"]([^'"]+)['"]\)|querySelector(?:All)?\(\s*['"]#([a-zA-Z0-9_-]+)['"]\))/g)) {
    const hit = m[1] || m[2];
    if (hit) scriptBoundIds.add(hit);
  }
  const disabledWrites = parseDynamicDisabledWrites(scriptText);
  return { idText, labelFor, scriptBoundIds, hasExternalScript, scriptText, disabledWrites, baseOrigin };
}

function accessibleLabelOf(doc: Doc, parent: ArrayLike<number>, idx: number, idText: Map<string, string>, labelFor: Map<string, string>): string {
  const t = doc.tags[idx];
  const labelledBy = getAttr(t.attrs, 'aria-labelledby')?.trim();
  if (labelledBy) {
    const joined = labelledBy.split(/\s+/).map((id) => idText.get(id) ?? '').filter(Boolean).join(' ').trim();
    if (joined) return joined;
  }
  const ariaLabel = getAttr(t.attrs, 'aria-label')?.trim();
  if (ariaLabel) return ariaLabel;
  if (t.name === 'input') {
    const type = (getAttr(t.attrs, 'type') ?? 'text').trim().toLowerCase();
    if (type === 'submit' || type === 'button' || type === 'reset') {
      return getAttr(t.attrs, 'value')?.trim() || (type === 'submit' ? 'Submit' : type === 'reset' ? 'Reset' : '');
    }
  }
  if (t.name === 'input' || t.name === 'select' || t.name === 'textarea') {
    const id = getAttr(t.attrs, 'id')?.trim();
    if (id && labelFor.has(id)) return labelFor.get(id)!;
    for (let p = parent[idx]; p >= 0; p = parent[p]) {
      if (doc.tags[p].name === 'label') {
        const txt = visibleInnerLabel(doc, p);
        if (txt) return txt;
        break;
      }
    }
    return getAttr(t.attrs, 'placeholder')?.trim() || getAttr(t.attrs, 'title')?.trim() || getAttr(t.attrs, 'name')?.trim() || '';
  }
  return visibleInnerLabel(doc, idx) || getAttr(t.attrs, 'title')?.trim() || getAttr(t.attrs, 'name')?.trim() || '';
}

function landmarkOf(doc: Doc, parent: ArrayLike<number>, idx: number): string {
  for (let p = parent[idx]; p >= 0; p = parent[p]) {
    const t = doc.tags[p];
    const role = (getAttr(t.attrs, 'role') ?? '').trim().toLowerCase();
    if (role === 'navigation') return 'nav';
    if (role === 'search' || role === 'form') return 'form';
    if (role === 'dialog' || role === 'alertdialog') return 'dialog';
    if (LANDMARKS.has(t.name)) return t.name;
  }
  return 'body';
}

function contextOf(doc: Doc, parent: ArrayLike<number>, idx: number, ownLabel: string): string {
  for (let p = parent[idx]; p >= 0; p = parent[p]) {
    const t = doc.tags[p];
    const cls = getAttr(t.attrs, 'class') ?? '';
    if (!ROW_CONTAINERS.has(t.name) && !(t.name === 'div' && ROW_CLASS_RE.test(cls))) continue;
    const inn = innerOf(doc, p);
    if (!inn) continue;
    const stripped = inn.inner.replace(/<(?:button|a)\b[^>]*>[\s\S]*?<\/(?:button|a)>/gi, ' ');
    const txt = normText(plainText(stripped));
    if (txt && txt !== ownLabel) return txt.slice(0, 60);
  }
  return '';
}

function ancestorFormIndex(doc: Doc, parent: ArrayLike<number>, idx: number, formIdToIdx: Map<string, number>): number {
  const explicit = getAttr(doc.tags[idx].attrs, 'form')?.trim();
  if (explicit && formIdToIdx.has(explicit)) return formIdToIdx.get(explicit)!;
  for (let p = parent[idx]; p >= 0; p = parent[p]) if (doc.tags[p].name === 'form') return p;
  return -1;
}

function bodyVisibleText(doc: Doc): string {
  let s = doc.masked
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ');
  if (doc.kind !== 'vue') s = s.replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, ' ');
  return plainText(s).trim();
}

function detectHydrationSignals(doc: Doc, parent: ArrayLike<number>, visibleText: string): {
  hasEmptyMountShell: boolean;
  hasLoadingPlaceholder: boolean;
  ariaBusy: boolean;
} {
  let hasEmptyMountShell = false;
  let ariaBusy = false;
  let hasSkeletonMarker = false;
  for (let i = 0; i < doc.tags.length; i++) {
    const t = doc.tags[i];
    if (t.close || SKIP_CONTAINERS.has(t.name)) continue;
    const id = getAttr(t.attrs, 'id')?.trim() ?? '';
    const cls = getAttr(t.attrs, 'class') ?? '';
    const role = (getAttr(t.attrs, 'role') ?? '').trim().toLowerCase();
    if ((getAttr(t.attrs, 'aria-busy') ?? '').trim().toLowerCase() === 'true') {
      if (t.name === 'body' || t.name === 'main' || MOUNT_ID_RE.test(id) || parent[i] <= 1) ariaBusy = true;
    }
    if (/\b(?:skeleton|spinner|loading-shell|shimmer)\b/i.test(cls) || hasAttr(t.attrs, 'data-skeleton') || role === 'progressbar') {
      hasSkeletonMarker = true;
    }
    if (MOUNT_ID_RE.test(id) || t.name === 'app-root') {
      const inn = innerOf(doc, i);
      const innerTxt = inn ? plainText(inn.inner).trim() : '';
      if (!innerTxt || LOADING_TEXT_RE.test(innerTxt)) hasEmptyMountShell = true;
    }
  }
  const hasLoadingPlaceholder = LOADING_TEXT_RE.test(visibleText) || (hasSkeletonMarker && visibleText.length < 80);
  return { hasEmptyMountShell, hasLoadingPlaceholder, ariaBusy };
}

interface FormAccum {
  tagIdx: number;
  line: number;
  action: string | null;
  method: string;
  handler: string | null;
  label: string;
  landmark: string;
  fields: Set<string>;
  enterInputs: number;
  totalFieldControls: number;
  hasOperationalSubmit: boolean;
  hasDisabledSubmit: boolean;
  submitMethods: Set<string>;
  stableId?: string;
}

function fieldKeyOf(t: Tag): string | null {
  const type = t.name === 'input' ? (getAttr(t.attrs, 'type') ?? 'text').trim().toLowerCase() : t.name;
  if (t.name === 'input' && EMPTY_INPUT_TYPES.has(type)) return null;
  const name = (getAttr(t.attrs, 'name') ?? getAttr(t.attrs, 'id') ?? getAttr(t.attrs, 'aria-label') ?? '').trim().toLowerCase();
  return name ? name.replace(/\[\]$/, '') : type;
}

function collectForms(doc: Doc, parent: ArrayLike<number>, idx: StaticIndexes): { formIdToIdx: Map<string, number>; forms: Map<number, FormAccum> } {
  const formIdToIdx = new Map<string, number>();
  const forms = new Map<number, FormAccum>();
  for (let i = 0; i < doc.tags.length; i++) {
    const t = doc.tags[i];
    if (t.close || t.name !== 'form' || isHiddenOrInert(doc, parent, i)) continue;
    const id = getAttr(t.attrs, 'id')?.trim();
    if (id) formIdToIdx.set(id, i);
    const action = normalizeHref(getAttr(t.attrs, 'action'), idx.baseOrigin);
    const method = (getAttr(t.attrs, 'method') ?? 'get').trim().toLowerCase();
    const handler = hasFrameworkHandler(doc, t, 'submit');
    const rawLbl = accessibleLabelOf(doc, parent, i, idx.idText, idx.labelFor);
    forms.set(i, {
      tagIdx: i, line: t.line, action, method, handler,
      label: rawLbl || (action ? `form ${action}` : 'form'),
      landmark: landmarkOf(doc, parent, i),
      fields: new Set<string>(), enterInputs: 0, totalFieldControls: 0,
      hasOperationalSubmit: !!handler, hasDisabledSubmit: false, submitMethods: new Set<string>(),
      stableId: id || getAttr(t.attrs, 'data-testid')?.trim() || undefined,
    });
  }
  return { formIdToIdx, forms };
}

function extractTagControl(
  doc: Doc,
  parent: ArrayLike<number>,
  i: number,
  forms: Map<number, FormAccum>,
  formIdToIdx: Map<string, number>,
  idx: StaticIndexes,
): Omit<ControlRecord, 'index'> | null {
  const t = doc.tags[i];
  const role = (getAttr(t.attrs, 'role') ?? '').trim().toLowerCase();
  const formIdx = ancestorFormIndex(doc, parent, i, formIdToIdx);
  const form = formIdx >= 0 ? forms.get(formIdx) : undefined;
  const disabled = isDisabledControl(doc, parent, i);
  const landmark = landmarkOf(doc, parent, i);
  const idAttr = getAttr(t.attrs, 'id')?.trim();
  const dataId = (getAttr(t.attrs, 'data-id') ?? getAttr(t.attrs, 'data-item-id') ?? getAttr(t.attrs, 'data-row-id') ?? getAttr(t.attrs, 'data-order-id'))?.trim().toLowerCase();
  const dataAction = getAttr(t.attrs, 'data-action')?.trim().toLowerCase();
  const ariaControls = (getAttr(t.attrs, 'aria-controls') ?? getAttr(t.attrs, 'popovertarget') ?? getAttr(t.attrs, 'data-target'))?.trim().toLowerCase();
  const stableId = (getAttr(t.attrs, 'data-testid') ?? idAttr ?? dataAction)?.trim().toLowerCase();

  if (t.name === 'a' || role === 'link') {
    const rawLbl = accessibleLabelOf(doc, parent, i, idx.idText, idx.labelFor);
    const label = normText(rawLbl);
    const rawHref = getAttr(t.attrs, 'href');
    if (SKIP_LINK_RE.test(label) && rawHref && /^#[a-z]/i.test(rawHref.trim())) return null;
    const href = normalizeHref(rawHref, idx.baseOrigin);
    const click = normalizeHandler(hasFrameworkHandler(doc, t, 'click'));
    const inNav = landmark === 'nav' || landmark === 'header';
    const operational = !disabled && (href !== null || !!click.handler);
    const brokenReason = disabled ? 'link is disabled' : !operational ? `link has dead destination (${rawHref ?? 'missing href'})` : undefined;
    return {
      line: t.line, kind: inNav ? 'nav-link' : 'link', label, rawLabel: rawLbl || rawHref || 'link',
      landmark, context: contextOf(doc, parent, i, label),
      outcome: { href: href ?? undefined, handler: click.handler, stableId, entityKey: dataId ?? click.entityKey, explicitWire: true },
      operational, brokenReason,
    };
  }

  if (t.name === 'button' || role === 'button' || (t.name === 'input' && /^(?:submit|button|reset)$/i.test(getAttr(t.attrs, 'type') ?? ''))) {
    const rawLbl = accessibleLabelOf(doc, parent, i, idx.idText, idx.labelFor);
    const label = normText(rawLbl);
    const explicitType = (getAttr(t.attrs, 'type') ?? '').trim().toLowerCase();
    const isSubmit = t.name === 'input'
      ? explicitType === 'submit'
      : explicitType === 'submit' || (!explicitType && form !== undefined && t.name === 'button');
    const formAction = normalizeHref(getAttr(t.attrs, 'formaction'), idx.baseOrigin);
    const formMethod = getAttr(t.attrs, 'formmethod')?.trim().toLowerCase();
    const effectiveMethod = formMethod || form?.method;
    const click = normalizeHandler(hasFrameworkHandler(doc, t, 'click'));
    const btnName = getAttr(t.attrs, 'name')?.trim().toLowerCase();
    const btnVal = getAttr(t.attrs, 'value')?.trim().toLowerCase();
    const nameValue = btnName && btnVal ? `${btnName}=${btnVal}` : undefined;
    const hasKeyboardRole = t.name === 'button' || t.name === 'input'
      || (hasAttr(t.attrs, 'tabindex') && !/^-\d+$/.test((getAttr(t.attrs, 'tabindex') ?? '').trim()));
    const explicitWire = !!(click.handler || formAction || ariaControls || dataAction || isSubmit || explicitType === 'reset' || (idAttr && idx.scriptBoundIds.has(idAttr)));

    if (isSubmit && form) {
      if (!disabled) { form.hasOperationalSubmit = true; form.submitMethods.add(effectiveMethod ?? form.method); }
      else form.hasDisabledSubmit = true;
    }
    const unattachedSubmit = isSubmit && !form && !formAction && !click.handler;
    const operational = !disabled && hasKeyboardRole && !unattachedSubmit;
    const brokenReason = disabled ? 'control is disabled'
      : !hasKeyboardRole ? 'custom role="button" lacks keyboard tabindex'
      : unattachedSubmit ? 'submit button is not attached to a form'
      : undefined;
    return {
      line: t.line, kind: isSubmit ? 'submit' : 'button', label, rawLabel: rawLbl || 'button',
      landmark, context: contextOf(doc, parent, i, label),
      outcome: {
        action: formAction ?? (isSubmit ? form?.action : undefined) ?? undefined, method: isSubmit ? effectiveMethod : undefined, handler: click.handler,
        formRef: form ? (form.action ?? form.stableId ?? `form@${form.line}`) : undefined,
        inputType: explicitType || (isSubmit ? 'submit' : 'button'),
        nameValue, target: ariaControls, stableId, entityKey: dataId ?? click.entityKey, explicitWire,
      },
      operational, brokenReason,
    };
  }

  if (t.name === 'input' || t.name === 'select' || t.name === 'textarea') {
    const fKey = fieldKeyOf(t);
    const inputType = t.name === 'input' ? (getAttr(t.attrs, 'type') ?? 'text').trim().toLowerCase() : t.name;
    if (form) {
      if (!disabled && fKey) {
        form.fields.add(fKey);
        form.totalFieldControls++;
        if (t.name === 'input' && ENTER_INPUT_TYPES.has(inputType)) form.enterInputs++;
      }
      return null;
    }
    if (!fKey) return null;
    const rawLbl = accessibleLabelOf(doc, parent, i, idx.idText, idx.labelFor);
    const label = normText(rawLbl);
    return {
      line: t.line, kind: 'input', label, rawLabel: rawLbl || fKey,
      landmark, context: contextOf(doc, parent, i, label),
      outcome: { inputType, stableId: stableId ?? fKey, entityKey: dataId },
      operational: !disabled, brokenReason: disabled ? 'input control is disabled' : undefined,
    };
  }
  return null;
}

/** Extract interactive tasks/controls and hydration signals from a static HTML or component document. */
export function extractStaticSnapshot(file: string, raw: string, baseOrigin?: string): PageSnapshot {
  const doc = parseDoc(file, raw);
  const { parent } = treeOf(doc);
  const indexes = buildStaticIndexes(doc, parent, baseOrigin ?? originOf(file));
  const visibleText = bodyVisibleText(doc);
  const hydration = detectHydrationSignals(doc, parent, visibleText);
  const { formIdToIdx, forms } = collectForms(doc, parent, indexes);

  const controls: ControlRecord[] = [];
  const btnMeta: Array<{
    rec: ControlRecord;
    dir: StepDirection | null;
    groupRoot: number;
    disabledByFieldset: boolean;
    hasKb: boolean;
    tagIdx: number;
  }> = [];
  for (let i = 0; i < doc.tags.length; i++) {
    const t = doc.tags[i];
    if (t.close || isHiddenOrInert(doc, parent, i)) continue;
    const rec = extractTagControl(doc, parent, i, forms, formIdToIdx, indexes);
    if (rec) {
      const full: ControlRecord = { ...rec, index: controls.length };
      controls.push(full);
      if (full.kind === 'button') {
        const hint = (getAttr(t.attrs, 'data-action') ?? '') + ' ' + (getAttr(t.attrs, 'id') ?? '') + ' ' + (getAttr(t.attrs, 'aria-label') ?? '');
        const ti = getAttr(t.attrs, 'tabindex');
        const hasKb = t.name === 'button' || t.name === 'input' || (ti !== null && !/^-\d+$/.test(ti.trim()));
        btnMeta.push({
          rec: full,
          dir: stepDirectionOf(full.rawLabel, hint),
          groupRoot: stepperGroupRoot(doc, parent, i),
          disabledByFieldset: isDisabledByFieldset(doc, parent, i),
          hasKb,
          tagIdx: i,
        });
      }
    }
  }
  for (const b of btnMeta) {
    if (b.rec.operational || b.rec.brokenReason !== 'control is disabled' || b.disabledByFieldset || !b.dir || b.groupRoot < 0) continue;
    const ctrlTokens = tokensForTag(doc.tags[b.tagIdx].attrs, true);
    const groupTokens = tokensForTag(doc.tags[b.groupRoot].attrs, true);
    const ownOnclick = getAttr(doc.tags[b.tagIdx].attrs, 'onclick') ?? '';
    const togglesThis = scriptTogglesControl(indexes.disabledWrites, indexes.scriptText, ownOnclick, ctrlTokens, groupTokens);
    if (!togglesThis && !(indexes.hasExternalScript && b.rec.outcome.explicitWire)) continue;
    const hasEnabledOpposite = btnMeta.some((o) =>
      o !== b && o.rec.operational && o.groupRoot === b.groupRoot && o.dir !== null
      && o.dir.group === b.dir!.group && o.dir.side !== b.dir!.side,
    );
    if (hasEnabledOpposite) {
      if (!b.hasKb) {
        b.rec.brokenReason = 'custom role="button" lacks keyboard tabindex';
        continue;
      }
      b.rec.operational = true;
      b.rec.brokenReason = undefined;
    }
  }
  for (const f of forms.values()) {
    const implicitEnterSubmit = !f.hasOperationalSubmit && !f.hasDisabledSubmit && !!f.action && f.enterInputs === 1 && f.totalFieldControls === 1;
    const operational = f.hasOperationalSubmit || implicitEnterSubmit;
    const effectiveMethod = f.submitMethods.size === 1 ? [...f.submitMethods][0] : f.method;
    const brokenReason = !operational
      ? (f.hasDisabledSubmit ? 'form submit button is disabled' : 'form has no operational submit button or submit handler')
      : undefined;
    controls.push({
      index: controls.length, line: f.line, kind: 'form', label: normText(f.label), rawLabel: f.label,
      landmark: f.landmark, context: '',
      outcome: {
        action: f.action ?? undefined, method: effectiveMethod, handler: f.handler ?? undefined,
        fields: [...f.fields].sort(), stableId: f.stableId, explicitWire: true,
      },
      operational, brokenReason,
    });
  }
  return { source: file, pageOrigin: indexes.baseOrigin, controls, visibleTextLen: visibleText.length, ...hydration };
}

/** Check whether a page snapshot is blank or an unhydrated SPA shell (returns reason when inconclusive). */
export function checkHydration(snap: PageSnapshot, role: 'before' | 'after'): string | null {
  if (snap.ariaBusy) return `${role} page is still loading (aria-busy="true")`;
  if (snap.hasEmptyMountShell) return `${role} page has an unhydrated mount shell`;
  if (snap.controls.length > 0) return null;
  if (snap.hasLoadingPlaceholder) return `${role} page shows only a loading or skeleton placeholder with 0 interactive controls`;
  if (snap.visibleTextLen === 0) return `${role} page has a blank DOM (0 visible characters, 0 interactive controls)`;
  if (snap.visibleTextLen < 20) return `${role} page appears unhydrated (${snap.visibleTextLen} visible characters, 0 interactive controls)`;
  return null;
}
