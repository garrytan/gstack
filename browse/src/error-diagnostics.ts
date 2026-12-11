/**
 * Actionable error diagnostics and retry-safety classification for browse commands.
 *
 * Responsibilities:
 *   1. wrapError(err): synchronous Playwright error translation (including
 *      click-interception call-log extraction).
 *   2. formatErrorWithDiagnostics(err, ctx): bounded, fault-tolerant live page
 *      diagnostics:
 *        - Missed locator/ref lookup -> up to 5 similar visible interactive controls
 *        - Intercepted/blocked click -> intercepting overlay element descriptor
 *   3. Retry-safety proofs for fail-fast chain execution:
 *        - isProvablyReadOnlyCommand(command, args)
 *        - didErrorNotReachPage(err)
 *        - didCommandResultNotReachPage(cr, command, args)
 */

import type { Frame, Locator, Page } from 'playwright';
import type { TabSession } from './tab-session';

const MAX_SIMILAR_CONTROLS = 5;
const MAX_DOM_SCAN = 200;
const DEFAULT_DIAG_TIMEOUT_MS = 400;

export interface VisibleControl {
  tag: string;
  role: string;
  name: string;
  id?: string;
  selectorHint: string;
  inViewport: boolean;
  classes?: string;
  inputName?: string;
  placeholder?: string;
}

export interface OverlayDescriptor {
  tag: string;
  id?: string;
  classes?: string[];
  role?: string;
  ariaModal?: boolean;
  text?: string;
  dismissHint?: string;
}

export interface ErrorDiagnosticContext {
  command?: string;
  args?: string[];
  session?: TabSession | null;
  target?: Page | Frame | null;
  timeoutMs?: number;
}

const PURE_READ_COMMANDS = new Set([
  'text', 'html', 'links', 'forms', 'accessibility',
  'css', 'attrs', 'perf', 'is', 'media', 'data', 'cookies',
  'url', 'tabs', 'status', 'snapshot', 'screenshot', 'pdf', 'responsive',
  'inspect', 'wait', 'ux-audit',
]);

const LOCATOR_TIMEOUT_RE = /(?:^|\b)(?:locator\.)?(click|fill|hover|selectOption|pressSequentially|waitFor|check|uncheck|dblclick|tap|textContent|innerText|inputValue|getAttribute|isVisible|isEnabled|isChecked|isEditable|scrollIntoViewIfNeeded):/i;
const INTERACT_TIMEOUT_RE = /(?:^|\b)(?:locator\.)?(click|fill|hover|selectOption|pressSequentially|check|uncheck|dblclick|tap):/i;
const NAV_TIMEOUT_RE = /(?:^|\b)(?:page\.)?goto:|Navigation/;
const REF_NOT_FOUND_RE = /^Ref (@[ec]\d+) not found\./;
const REF_STALE_RE = /^Ref (@[ec]\d+) \(([^)]+)\) is stale\b/;

/**
 * Strip control characters, collapse whitespace, and truncate so diagnostic
 * snippets stay single-line and low-token.
 */
export function sanitizeSnippet(raw: string, maxLen: number): string {
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, Math.max(0, maxLen - 1)).trimEnd() + '…';
}

/**
 * Whether a command invocation is provably read-only (cannot mutate page state).
 * Excludes js/eval (arbitrary JS can mutate DOM or send POST requests),
 * storage set/clear, --clear flags on buffers, and --out disk writes.
 */
export function isProvablyReadOnlyCommand(command: string, args: string[] = []): boolean {
  if (args.some(a => a === '--out' || a.startsWith('--out='))) return false;
  if (PURE_READ_COMMANDS.has(command)) return true;
  if (command === 'console' || command === 'network' || command === 'dialog') {
    return !args.includes('--clear');
  }
  if (command === 'storage') {
    return args.length === 0 || (args[0] !== 'set' && args[0] !== 'clear');
  }
  return false;
}

/**
 * Inspect a raw error BEFORE wrapping to prove whether the failing command
 * never reached or mutated the page. Defaults to false unless proven.
 */
export function didErrorNotReachPage(err: any): boolean {
  const msg = err?.message || String(err || '');
  if (!msg) return false;

  if (/^Usage:/i.test(msg)) return true;
  if (REF_NOT_FOUND_RE.test(msg) || REF_STALE_RE.test(msg)) return true;
  if (/^Cannot click <option> elements\./.test(msg)) return true;
  if (/^Cannot use \S+ inside a frame\./.test(msg)) return true;
  if (/^Unknown (?:read |write |meta )?command:/i.test(msg)) return true;
  if (/^Chain rejected:/i.test(msg)) return true;
  if (/^Path must be within\b/.test(msg)) return true;

  if (msg.includes('strict mode violation') || (msg.includes('resolved to') && msg.includes('elements'))) {
    return true;
  }

  if (
    (err?.name === 'TimeoutError' || /timeout/i.test(msg)) &&
    INTERACT_TIMEOUT_RE.test(msg)
  ) {
    // If Playwright logged that it began performing the action, we cannot prove
    // the page was untouched (e.g. a click may have fired before blocking on a dialog).
    if (/performing\s+\w+\s+action/i.test(msg)) return false;
    if (
      msg.includes('Call log:') && (
        /waiting for locator\(/i.test(msg) ||
        /intercepts pointer events/i.test(msg) ||
        /element is not (?:visible|enabled|editable|stable)/i.test(msg) ||
        /waiting for element to be (?:visible|enabled|editable|stable)/i.test(msg)
      )
    ) {
      return true;
    }
    return false;
  }

  return false;
}

/**
 * Decide whether a failed subcommand result inside `chain` proves the failed
 * step did not reach or mutate the page.
 */
export function didCommandResultNotReachPage(
  cr: { status: number; result: string; didNotReachPage?: boolean },
  command: string,
  args: string[] = [],
): boolean {
  if (isProvablyReadOnlyCommand(command, args)) return true;
  if (cr.didNotReachPage === true) return true;
  if (cr.status === 400 || cr.status === 403 || cr.status === 404) return true;
  if (cr.didNotReachPage === false) return false;

  // Fallback when executeCommand is a direct test stub that does not populate
  // didNotReachPage: accept only deterministic pre-action error messages.
  let errMsg = cr.result;
  try {
    errMsg = JSON.parse(cr.result).error || cr.result;
  } catch {
    // plain text error
  }
  if (didErrorNotReachPage({ message: errMsg })) return true;
  if (/was blocked by an intercepting overlay:/i.test(errMsg)) return true;
  if (/^Selector matched multiple elements\./.test(errMsg)) return true;
  return false;
}

/**
 * Parse the intercepting element snippet out of Playwright's pointer-event
 * interception call log, as a zero-latency fallback when live DOM probing is
 * unavailable.
 */
export function extractInterceptingOverlayFromError(msg: string): string | null {
  if (!/intercepts pointer events/i.test(msg)) return null;
  const lineMatch = msg.match(
    /-\s*(<[^>\n]+>(?:[^<\n]*<\/[^>\n]+>)?(?:\s+from\s+<[^>\n]+>[^\n]*?subtree)?)\s+intercepts pointer events/i,
  ) ?? msg.match(/(<[^>\n]+>[^\n]{0,160}?)\s+intercepts pointer events/i);
  if (!lineMatch) return null;
  return sanitizeSnippet(lineMatch[1], 160);
}

/**
 * Synchronous Playwright error translation into actionable messages for AI agents.
 */
export function wrapError(err: any): string {
  const msg = err?.message || String(err);

  const intercepted = extractInterceptingOverlayFromError(msg);
  if (intercepted) {
    return (
      `Action was blocked by an intercepting overlay: ${intercepted}\n` +
      `Dismiss or bypass the overlay before retrying.`
    );
  }

  if (err?.name === 'TimeoutError' || msg.includes('Timeout') || msg.includes('timeout')) {
    if (INTERACT_TIMEOUT_RE.test(msg)) {
      return `Element not found or not interactable within timeout. Check your selector or run 'snapshot' for fresh refs.`;
    }
    if (NAV_TIMEOUT_RE.test(msg)) {
      return `Page navigation timed out. The URL may be unreachable or the page may be loading slowly.`;
    }
    return `Operation timed out: ${msg.split('\n')[0]}`;
  }

  if (msg.includes('resolved to') && msg.includes('elements')) {
    return `Selector matched multiple elements. Be more specific or use @refs from 'snapshot'.`;
  }

  return msg;
}

export function formatOverlayDescriptor(o: OverlayDescriptor): string {
  let desc = `<${o.tag}`;
  if (o.id) desc += `#${o.id}`;
  if (o.classes && o.classes.length > 0) desc += `.${o.classes.slice(0, 3).join('.')}`;
  if (o.role) desc += ` role="${o.role}"`;
  if (o.ariaModal) desc += ' aria-modal="true"';
  desc += '>';
  if (o.text) desc += ` "${o.text}"`;
  if (o.dismissHint) desc += ` (dismiss: ${o.dismissHint})`;
  return desc;
}

function tokenizeQuery(text: string): string[] {
  const withoutRefs = text.replace(/@[ec]\d+\b/g, ' ');
  const splitCamel = withoutRefs.replace(/([a-z])([A-Z])/g, '$1 $2');
  const raw = splitCamel.toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length >= 2);
  return Array.from(new Set(raw));
}

function extractLeadingTag(selector?: string): string | null {
  if (!selector || selector.startsWith('@')) return null;
  const m = selector.trim().match(/^([a-z][a-z0-9]*)(?:[#.\[\s:]|$)/i);
  return m ? m[1].toLowerCase() : null;
}

function levenshteinBounded(a: string, b: string, maxDist: number): number {
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      curr.push(val);
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    prev = curr;
  }
  return prev[b.length];
}

/**
 * Pure ranking of visible interactive controls by similarity to a missed
 * selector/ref and command type, bounded to at most `limit` controls.
 */
export function rankSimilarControls(
  controls: VisibleControl[],
  query: { selector?: string; command?: string; staleHint?: string },
  limit = MAX_SIMILAR_CONTROLS,
): VisibleControl[] {
  if (controls.length === 0 || limit <= 0) return [];
  const queryTokens = tokenizeQuery(`${query.selector || ''} ${query.staleHint || ''}`);
  const leadingTag = extractLeadingTag(query.selector);
  const cmd = query.command || '';

  const scored = controls.map((ctrl, idx) => {
    let score = 0;
    const candidateTokens = tokenizeQuery(
      [ctrl.name, ctrl.id, ctrl.selectorHint, ctrl.classes, ctrl.inputName, ctrl.placeholder, ctrl.role, ctrl.tag]
        .filter(Boolean)
        .join(' '),
    );

    for (const qt of queryTokens) {
      let best = 0;
      for (const ct of candidateTokens) {
        if (ct === qt) {
          best = Math.max(best, 10);
          break;
        }
        if (qt.length >= 3 && ct.length >= 3 && (ct.includes(qt) || qt.includes(ct))) {
          best = Math.max(best, 5);
        } else if (qt.length >= 4 && ct.length >= 4) {
          const maxD = qt.length >= 6 ? 2 : 1;
          if (levenshteinBounded(qt, ct, maxD) <= maxD) {
            best = Math.max(best, 4);
          }
        }
      }
      score += best;
    }

    if (leadingTag && (ctrl.tag === leadingTag || ctrl.role === leadingTag)) {
      score += 3;
    }
    if (cmd === 'fill' || cmd === 'type') {
      if (ctrl.role === 'textbox' || ctrl.role === 'searchbox' || ctrl.tag === 'input' || ctrl.tag === 'textarea') score += 4;
    } else if (cmd === 'select') {
      if (ctrl.role === 'combobox' || ctrl.role === 'listbox' || ctrl.tag === 'select') score += 4;
    } else if (cmd === 'click') {
      if (ctrl.role === 'button' || ctrl.role === 'link' || ctrl.role === 'tab' || ctrl.role === 'menuitem' || ctrl.role === 'checkbox' || ctrl.role === 'radio') score += 2;
    }

    if (ctrl.inViewport) score += 2;
    if (ctrl.name) score += 1;

    return { ctrl, score, idx };
  });

  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx));
  return scored.slice(0, limit).map(s => s.ctrl);
}

export function formatSimilarControls(controls: VisibleControl[]): string {
  if (controls.length === 0) return '';
  const lines = controls.slice(0, MAX_SIMILAR_CONTROLS).map((c) => {
    const label = c.name ? ` "${sanitizeSnippet(c.name, 50)}"` : '';
    const hint = c.selectorHint ? ` (${sanitizeSnippet(c.selectorHint, 50)})` : '';
    return `  - ${c.role || c.tag}${label}${hint}`;
  });
  return `Similar visible controls (${lines.length}):\n${lines.join('\n')}`;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve(null);
    }, timeoutMs);
    promise.then(
      (val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(val);
      },
      () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

function extractTargetSelector(command?: string, args?: string[]): string | undefined {
  if (!command || !args || args.length === 0) return undefined;
  if (command === 'type') {
    const idx = args.indexOf('--selector');
    return idx >= 0 ? args[idx + 1] : undefined;
  }
  if (command === 'wait' && args[0]?.startsWith('--')) return undefined;
  if (['click', 'fill', 'select', 'hover', 'wait', 'is', 'attrs', 'css', 'scroll', 'upload'].includes(command)) {
    return args[0];
  }
  return undefined;
}

async function probeInterceptingOverlay(
  target: Page | Frame,
  selector?: string,
  refLocator?: Locator | null,
  timeoutMs = DEFAULT_DIAG_TIMEOUT_MS,
): Promise<OverlayDescriptor | null> {
  if (!target || typeof target.evaluate !== 'function') return null;

  let refPoint: { cx: number; cy: number } | null = null;
  if (refLocator) {
    refPoint = await withTimeout(
      refLocator.evaluate((el) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
      }),
      timeoutMs,
    );
  }

  return withTimeout(
    target.evaluate(({ sel, point }) => {
      const clean = (s: string, max: number) => s.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
      const describe = (chosen: Element): OverlayDescriptor => {
        const classes = typeof (chosen as HTMLElement).className === 'string'
          ? (chosen as HTMLElement).className.trim().split(/\s+/).filter(Boolean).slice(0, 3)
          : [];
        const text = clean((chosen as HTMLElement).innerText || chosen.getAttribute('aria-label') || '', 80);
        let dismissHint: string | undefined;
        const btns = Array.from(chosen.querySelectorAll('button, [role="button"], a[href]')).slice(0, 15);
        for (const btn of btns) {
          const bs = window.getComputedStyle(btn);
          const br = btn.getBoundingClientRect();
          if (bs.display === 'none' || bs.visibility === 'hidden' || br.width <= 0 || br.height <= 0) continue;
          const bLabel = clean(btn.getAttribute('aria-label') || (btn as HTMLElement).innerText || '', 30);
          const bCls = typeof (btn as HTMLElement).className === 'string' ? (btn as HTMLElement).className : '';
          if (
            /^(x|×|✕|close|dismiss|accept|agree|ok|got it|continue|no thanks|skip|cancel)/i.test(bLabel) ||
            /close|dismiss/i.test(btn.id || '') ||
            /close|dismiss/i.test(bCls)
          ) {
            const bSel = btn.id ? `#${btn.id}` : btn.tagName.toLowerCase();
            dismissHint = bLabel ? `"${bLabel}" (${bSel})` : bSel;
            break;
          }
        }
        return {
          tag: chosen.tagName.toLowerCase(),
          id: chosen.id || undefined,
          classes: classes.length > 0 ? classes : undefined,
          role: chosen.getAttribute('role') || undefined,
          ariaModal: chosen.getAttribute('aria-modal') === 'true' || undefined,
          text: text || undefined,
          dismissHint,
        };
      };

      const overlayRe = /(modal|overlay|backdrop|dialog|cookie|consent|banner|popup|drawer|interstitial|paywall|toast)/i;
      let targetEl: Element | null = null;
      if (sel && !sel.startsWith('@')) {
        try { targetEl = document.querySelector(sel); } catch { targetEl = null; }
      }

      let probeX: number | null = point ? point.cx : null;
      let probeY: number | null = point ? point.cy : null;
      if ((probeX === null || probeY === null) && targetEl) {
        const rect = targetEl.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          probeX = rect.left + rect.width / 2;
          probeY = rect.top + rect.height / 2;
        }
      }

      if (probeX !== null && probeY !== null) {
        const cx = Math.min(Math.max(probeX, 0), Math.max(0, window.innerWidth - 1));
        const cy = Math.min(Math.max(probeY, 0), Math.max(0, window.innerHeight - 1));
        const hit = document.elementFromPoint(cx, cy);
        if (hit && (!targetEl || (hit !== targetEl && !targetEl.contains(hit)))) {
          let chosen: Element = hit;
          let cur: Element | null = hit;
          while (cur && cur !== document.body && cur !== document.documentElement) {
            if (targetEl && cur.contains(targetEl)) break;
            const role = cur.getAttribute('role') || '';
            const cls = typeof (cur as HTMLElement).className === 'string' ? (cur as HTMLElement).className : '';
            const id = cur.id || '';
            const style = window.getComputedStyle(cur);
            const isModal = role === 'dialog' || role === 'alertdialog' || cur.getAttribute('aria-modal') === 'true' || cur.tagName === 'DIALOG';
            const isPositionedOverlay =
              (style.position === 'fixed' || style.position === 'sticky' || style.position === 'absolute') &&
              (overlayRe.test(cls) || overlayRe.test(id) || parseInt(style.zIndex || '0', 10) >= 10);
            if (isModal) { chosen = cur; break; }
            if (isPositionedOverlay) chosen = cur;
            cur = cur.parentElement;
          }
          return describe(chosen);
        }
      }

      const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]')).slice(0, 10);
      for (const dlg of dialogs) {
        const style = window.getComputedStyle(dlg);
        const r = dlg.getBoundingClientRect();
        if (style.display !== 'none' && style.visibility !== 'hidden' && r.width > 0 && r.height > 0) {
          return describe(dlg);
        }
      }
      return null;
    }, { sel: selector || '', point: refPoint }),
    timeoutMs,
  );
}

async function collectVisibleControls(
  target: Page | Frame,
  timeoutMs = DEFAULT_DIAG_TIMEOUT_MS,
): Promise<VisibleControl[]> {
  if (!target || typeof target.evaluate !== 'function') return [];

  const collected = await withTimeout(
    target.evaluate((maxScan: number) => {
      const clean = (s: string, max: number) => s.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
      const selector = [
        'button', 'a[href]', 'input:not([type="hidden"])', 'select', 'textarea',
        '[role="button"]', '[role="link"]', '[role="textbox"]', '[role="combobox"]',
        '[role="checkbox"]', '[role="radio"]', '[role="tab"]', '[role="menuitem"]',
        '[role="switch"]', '[role="searchbox"]', '[role="option"]',
        '[contenteditable="true"]', '[tabindex]:not([tabindex="-1"])',
      ].join(', ');

      const nodes = document.querySelectorAll(selector);
      const out: VisibleControl[] = [];
      const seen = new Set<string>();
      const limit = Math.min(nodes.length, maxScan);

      for (let i = 0; i < limit; i++) {
        const el = nodes[i] as HTMLElement;
        if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') continue;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') === 0) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;

        const tag = el.tagName.toLowerCase();
        const inputType = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
        let role = el.getAttribute('role') || '';
        if (!role) {
          if (tag === 'a') role = 'link';
          else if (tag === 'button') role = 'button';
          else if (tag === 'select') role = 'combobox';
          else if (tag === 'textarea') role = 'textbox';
          else if (tag === 'input') {
            if (inputType === 'checkbox') role = 'checkbox';
            else if (inputType === 'radio') role = 'radio';
            else if (inputType === 'submit' || inputType === 'button' || inputType === 'reset') role = 'button';
            else if (inputType === 'search') role = 'searchbox';
            else role = 'textbox';
          } else {
            role = tag;
          }
        }

        // Accessible label without reading user-entered input .value (prevents secret/PII leakage)
        let label = el.getAttribute('aria-label') || '';
        if (!label) {
          const labelledBy = el.getAttribute('aria-labelledby');
          if (labelledBy) {
            label = labelledBy.split(/\s+/).map(id => document.getElementById(id)?.textContent || '').join(' ');
          }
        }
        if (!label && (tag === 'input' || tag === 'select' || tag === 'textarea')) {
          if (el.id) {
            const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
            if (lbl) label = lbl.textContent || '';
          }
          if (!label) {
            const wrappingLabel = el.closest('label');
            if (wrappingLabel) label = wrappingLabel.textContent || '';
          }
          if (!label && (inputType === 'submit' || inputType === 'button' || inputType === 'reset')) {
            label = el.getAttribute('value') || '';
          }
          if (!label) label = el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '';
        }
        if (!label && tag !== 'input' && tag !== 'select' && tag !== 'textarea') {
          label = el.innerText || el.textContent || el.getAttribute('title') || '';
        }

        const name = clean(label, 50);
        const id = el.id || undefined;
        const testId = el.getAttribute('data-testid') || '';
        const inputName = el.getAttribute('name') || undefined;
        const placeholder = el.getAttribute('placeholder') || undefined;
        const ariaLabel = el.getAttribute('aria-label') || '';
        const classes = typeof el.className === 'string' ? clean(el.className, 60) : undefined;

        let selectorHint: string;
        if (id) selectorHint = `#${id}`;
        else if (testId) selectorHint = `[data-testid="${clean(testId, 40)}"]`;
        else if (inputName) selectorHint = `${tag}[name="${clean(inputName, 40)}"]`;
        else if (ariaLabel) selectorHint = `${tag}[aria-label="${clean(ariaLabel, 40)}"]`;
        else if (placeholder) selectorHint = `${tag}[placeholder="${clean(placeholder, 40)}"]`;
        else if (tag === 'a' && el.getAttribute('href')) selectorHint = `a[href="${clean(el.getAttribute('href') || '', 40)}"]`;
        else if (classes) selectorHint = `${tag}.${classes.split(' ')[0]}`;
        else selectorHint = tag;

        const key = `${role}|${name}|${selectorHint}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const inViewport = rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth;
        out.push({ tag, role, name, id, selectorHint, inViewport, classes, inputName, placeholder });
      }
      return out;
    }, MAX_DOM_SCAN),
    timeoutMs,
  );

  return collected ?? [];
}

/**
 * Translate Playwright/browse errors and enrich with bounded live DOM
 * diagnostics for intercepted clicks and missed locator/ref lookups.
 * Always fails gracefully if page inspection throws or times out.
 */
export async function formatErrorWithDiagnostics(
  err: any,
  ctx?: ErrorDiagnosticContext,
): Promise<string> {
  const msg = err?.message || String(err);
  const timeoutMs = ctx?.timeoutMs ?? DEFAULT_DIAG_TIMEOUT_MS;
  const selector = extractTargetSelector(ctx?.command, ctx?.args);

  let target: Page | Frame | null = ctx?.target ?? null;
  if (!target && ctx?.session) {
    try {
      target = ctx.session.getActiveFrameOrPage();
    } catch {
      target = null;
    }
  }

  // 1. Intercepted / blocked click or pointer action
  if (/intercepts pointer events/i.test(msg)) {
    let refLocator: Locator | null = null;
    if (selector && (selector.startsWith('@e') || selector.startsWith('@c')) && ctx?.session) {
      try {
        const resolved = await ctx.session.resolveRef(selector);
        if ('locator' in resolved) refLocator = resolved.locator;
      } catch {
        refLocator = null;
      }
    }

    const liveOverlay = target
      ? await probeInterceptingOverlay(target, selector, refLocator, timeoutMs)
      : null;
    const callLogOverlay = extractInterceptingOverlayFromError(msg);
    const overlaySummary = liveOverlay
      ? formatOverlayDescriptor(liveOverlay)
      : callLogOverlay || '(unknown overlay element)';

    const actionPrefix = ctx?.command === 'click'
      ? (selector ? `Click on "${selector}"` : 'Click')
      : (selector ? `Action (${ctx?.command || 'interact'}) on "${selector}"` : 'Action');
    return (
      `${actionPrefix} was blocked by an intercepting overlay: ${overlaySummary}\n` +
      `Dismiss or bypass the overlay before retrying.`
    );
  }

  // 2. Missed locator / ref lookup (ref not found, stale ref, or locator timeout)
  const baseMsg = wrapError(err);
  const staleMatch = msg.match(REF_STALE_RE);
  const isRefMiss = REF_NOT_FOUND_RE.test(msg) || Boolean(staleMatch);
  const isLocatorTimeout =
    (err?.name === 'TimeoutError' || /timeout/i.test(msg)) &&
    LOCATOR_TIMEOUT_RE.test(msg);

  if ((isRefMiss || isLocatorTimeout) && target) {
    const controls = await collectVisibleControls(target, timeoutMs);
    if (controls.length > 0) {
      const similar = rankSimilarControls(
        controls,
        {
          selector,
          command: ctx?.command,
          staleHint: staleMatch?.[2],
        },
        MAX_SIMILAR_CONTROLS,
      );
      const block = formatSimilarControls(similar);
      if (block) return `${baseMsg}\n${block}`;
    }
  }

  return baseMsg;
}
