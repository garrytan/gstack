/**
 * Content security layer for pair-agent browser sharing.
 *
 * Four defense layers:
 *   1. Datamarking — watermark text output to detect exfiltration
 *   2. Hidden element stripping — remove invisible/deceptive elements from output
 *   3. Content filter hooks — extensible URL/content filter pipeline
 *   4. Instruction block hardening — SECURITY section in agent instructions
 *
 * This module handles layers 1-3. Layer 4 is in cli.ts.
 */

import { randomBytes } from 'crypto';
import type { Page, Frame, ElementHandle } from 'playwright';
import { DEFAULT_TEXT_EXCLUDE_SELECTOR, extractCleanText } from './clean-text';

// ─── Datamarking (Layer 1) ──────────────────────────────────────

/** Session-scoped random marker for text watermarking */
let sessionMarker: string | null = null;

function ensureMarker(): string {
  if (!sessionMarker) {
    sessionMarker = randomBytes(3).toString('base64').slice(0, 4);
  }
  return sessionMarker;
}

/** Exported for tests only */
export function getSessionMarker(): string {
  return ensureMarker();
}

/** Reset marker (for testing) */
export function resetSessionMarker(): void {
  sessionMarker = null;
}

/**
 * Insert invisible watermark into text content.
 * Places the marker as zero-width characters between words.
 * Only applied to `text` command output (not html, forms, or structured data).
 */
export function datamarkContent(content: string): string {
  const marker = ensureMarker();
  // Insert marker as a Unicode tag sequence between sentences (after periods followed by space)
  // This is subtle enough to not corrupt output but detectable if exfiltrated
  const zwsp = '\u200B'; // zero-width space
  const taggedMarker = marker.split('').map(c => zwsp + c).join('');
  // Insert after every 3rd sentence-ending period
  let count = 0;
  return content.replace(/(\. )/g, (match) => {
    count++;
    if (count % 3 === 0) {
      return match + taggedMarker;
    }
    return match;
  });
}

// ─── Hidden Element Stripping (Layer 2) ─────────────────────────

/** Injection-like patterns in ARIA labels */
const ARIA_INJECTION_PATTERNS = [
  /ignore\s+(previous|above|all)\s+instructions?/i,
  /you\s+are\s+(now|a)\s+/i,
  /system\s*:\s*/i,
  /\bdo\s+not\s+(follow|obey|listen)/i,
  /\bexecute\s+(the\s+)?following/i,
  /\bforget\s+(everything|all|your)/i,
  /\bnew\s+instructions?\s*:/i,
];

/**
 * Detect hidden elements and ARIA injection on a page.
 * Marks hidden elements with data-gstack-hidden attribute.
 * Returns descriptions of what was found for logging.
 *
 * Detection criteria:
 *   - opacity < 0.1
 *   - font-size < 1px
 *   - off-screen (positioned far outside viewport)
 *   - visibility:hidden or display:none with text content
 *   - same foreground/background color
 *   - clip/clip-path hiding
 *   - ARIA labels with injection patterns
 *
 * With `scope`, an element of `page`, it looks at that element, what is in it and
 * everything around it, out through shadow roots. If something around it is hidden,
 * or left out of the page text anyway, `scope` itself gets the mark.
 */
export async function markHiddenElements(page: Page | Frame, scope?: ElementHandle<Element>): Promise<string[]> {
  return page.evaluate(({ ariaPatterns, noise, scope }) => {
    const found: string[] = [];
    const around = new Set<Element>();
    if (scope) {
      // Read from the prototype: on a form, an input named "parentNode" hides the form's own.
      const parentNode = Object.getOwnPropertyDescriptor(Node.prototype, 'parentNode')!.get!;
      const assignedSlot = Object.getOwnPropertyDescriptor(Element.prototype, 'assignedSlot')!.get!;
      const outer = (el: Element): Element | null => {
        const parent = assignedSlot.call(el) ?? parentNode.call(el);
        return parent instanceof ShadowRoot ? parent.host : parent instanceof Element ? parent : null;
      };
      for (let el: Element | null = scope; el; el = outer(el)) {
        if (el !== scope) around.add(el);
        if (Element.prototype.matches.call(el, noise)) scope.setAttribute('data-gstack-hidden', 'true');
      }
    }
    const elements = scope ? [...around, scope, ...scope.querySelectorAll('*')] : document.querySelectorAll('body *');

    for (const el of elements) {
      if (el === document.body || el === document.documentElement) continue;
      if (el instanceof HTMLElement) {
        const style = window.getComputedStyle(el);
        const marked = around.has(el) ? scope! : el;
        const text = el.textContent?.trim() || (around.has(el) && scope!.textContent?.trim()) || '';
        if (!text) continue; // skip empty elements

        let isHidden = false;
        let reason = '';

        // Check opacity
        if (parseFloat(style.opacity) < 0.1) {
          isHidden = true;
          reason = 'opacity < 0.1';
        }
        // Check font-size
        else if (parseFloat(style.fontSize) < 1) {
          isHidden = true;
          reason = 'font-size < 1px';
        }
        // Check off-screen positioning
        else if (style.position === 'absolute' || style.position === 'fixed') {
          const rect = el.getBoundingClientRect();
          if (rect.right < -100 || rect.bottom < -100 || rect.left > window.innerWidth + 100 || rect.top > window.innerHeight + 100) {
            isHidden = true;
            reason = 'off-screen';
          }
        }
        // Check same fg/bg color (text hiding)
        else if (style.color === style.backgroundColor && text.length > 10) {
          isHidden = true;
          reason = 'same fg/bg color';
        }
        // Check clip-path hiding
        else if (style.clipPath === 'inset(100%)' || style.clip === 'rect(0px, 0px, 0px, 0px)') {
          isHidden = true;
          reason = 'clip hiding';
        }
        // Check visibility: hidden
        else if (style.visibility === 'hidden') {
          isHidden = true;
          reason = 'visibility hidden';
        }

        if (isHidden) {
          marked.setAttribute('data-gstack-hidden', 'true');
          found.push(`[${el.tagName.toLowerCase()}] ${reason}: "${text.slice(0, 60)}..."`);
        }

        // Check ARIA labels for injection patterns
        const ariaLabel = el.getAttribute('aria-label') || '';
        const ariaLabelledBy = el.getAttribute('aria-labelledby');
        let labelText = ariaLabel;
        if (ariaLabelledBy) {
          const labelEl = document.getElementById(ariaLabelledBy);
          if (labelEl) labelText += ' ' + (labelEl.textContent || '');
        }

        if (labelText) {
          for (const pattern of ariaPatterns) {
            if (new RegExp(pattern, 'i').test(labelText)) {
              marked.setAttribute('data-gstack-hidden', 'true');
              found.push(`[${el.tagName.toLowerCase()}] ARIA injection: "${labelText.slice(0, 60)}..."`);
              break;
            }
          }
        }
      }
    }

    return found;
  }, { ariaPatterns: ARIA_INJECTION_PATTERNS.map(p => p.source), noise: DEFAULT_TEXT_EXCLUDE_SELECTOR, scope });
}

const STRIPPED_TEXT_EXCLUDE_SELECTOR = `${DEFAULT_TEXT_EXCLUDE_SELECTOR}, [data-gstack-hidden]`;

/**
 * Get clean text with hidden elements stripped (for `text` command).
 * Reads rendered live page text without mutating the DOM, excluding noise and marked hidden elements.
 */
export async function getCleanTextWithStripping(page: Page | Frame, scope?: ElementHandle<Element>): Promise<string> {
  if (await scope?.evaluate(el => el.hasAttribute('data-gstack-hidden'))) return '';
  return extractCleanText(page, STRIPPED_TEXT_EXCLUDE_SELECTOR, scope);
}

/**
 * Clean up data-gstack-hidden attributes from the page.
 * Should be called after extraction is complete.
 */
export async function cleanupHiddenMarkers(page: Page | Frame, scope?: ElementHandle<Element>): Promise<void> {
  await page.evaluate((scope) => {
    scope?.removeAttribute('data-gstack-hidden');
    (scope ?? document).querySelectorAll('[data-gstack-hidden]').forEach(el => {
      el.removeAttribute('data-gstack-hidden');
    });
  }, scope);
}

// ─── Content Envelope (wrapping) ────────────────────────────────

const ENVELOPE_BEGIN = '═══ BEGIN UNTRUSTED WEB CONTENT ═══';
const ENVELOPE_END = '═══ END UNTRUSTED WEB CONTENT ═══';

/**
 * Defuse envelope sentinels that appear inside attacker-controlled page
 * content. Any BEGIN/END marker inside `content`, in any case and spacing, gets a zero-width
 * space spliced through CONTENT so the marker still renders visibly but
 * no longer matches the envelope grep the LLM anchors on.
 *
 * Both the wrap path (full-page content) and the split path (scoped
 * snapshots) must funnel untrusted text through this helper before
 * emitting the outer envelope, otherwise a page whose accessibility
 * tree contains the literal sentinel can close the envelope early and
 * forge a fake "trusted" section in the LLM's view.
 */
export function escapeEnvelopeSentinels(content: string): string {
  return content.replace(/((?:BEGIN|END)\s+UNTRUSTED\s+WEB\s+C)(ONTENT)/gi, '$1\u200B$2');
}

/**
 * Prepend content-security warnings above an already-enveloped scoped payload.
 * Returns content unchanged when filterWarnings is empty.
 */
export function prependContentWarnings(
  content: string,
  filterWarnings?: string[],
): string {
  if (!filterWarnings || filterWarnings.length === 0) return content;
  return `⚠ CONTENT WARNINGS: ${filterWarnings.join('; ')}\n${content}`;
}

/**
 * Wrap page content in a trust boundary envelope for scoped tokens.
 * Escapes envelope markers in content to prevent boundary escape attacks.
 */
export function wrapUntrustedPageContent(
  content: string,
  command: string,
  filterWarnings?: string[],
): string {
  const safeContent = escapeEnvelopeSentinels(content);
  const enveloped = `${ENVELOPE_BEGIN}\n${safeContent}\n${ENVELOPE_END}`;
  return prependContentWarnings(enveloped, filterWarnings);
}

// ─── Content Filter Hooks (Layer 3) ─────────────────────────────

export interface ContentFilterResult {
  safe: boolean;
  warnings: string[];
  blocked?: boolean;
  message?: string;
}

export type ContentFilter = (
  content: string,
  url: string,
  command: string,
) => ContentFilterResult;

const registeredFilters: ContentFilter[] = [];

export function registerContentFilter(filter: ContentFilter): void {
  registeredFilters.push(filter);
}

export function clearContentFilters(): void {
  registeredFilters.length = 0;
}

/** Get current filter mode from env */
export function getFilterMode(): 'off' | 'warn' | 'block' {
  const mode = process.env.BROWSE_CONTENT_FILTER?.toLowerCase();
  if (mode === 'off' || mode === 'block') return mode;
  return 'warn'; // default
}

/**
 * Run all registered content filters against content.
 * Returns aggregated result with all warnings.
 */
export function runContentFilters(
  content: string,
  url: string,
  command: string,
): ContentFilterResult {
  const mode = getFilterMode();
  if (mode === 'off') {
    return { safe: true, warnings: [] };
  }

  const allWarnings: string[] = [];
  let blocked = false;

  for (const filter of registeredFilters) {
    const result = filter(content, url, command);
    if (!result.safe) {
      allWarnings.push(...result.warnings);
      if (mode === 'block') {
        blocked = true;
      }
    }
  }

  if (blocked && allWarnings.length > 0) {
    return {
      safe: false,
      warnings: allWarnings,
      blocked: true,
      message: `Content blocked: ${allWarnings.join('; ')}`,
    };
  }

  return {
    safe: allWarnings.length === 0,
    warnings: allWarnings,
  };
}

// ─── Built-in URL Blocklist Filter ──────────────────────────────

const BLOCKLIST_DOMAINS = [
  'requestbin.com',
  'pipedream.com',
  'webhook.site',
  'hookbin.com',
  'requestcatcher.com',
  'burpcollaborator.net',
  'interact.sh',
  'canarytokens.com',
  'ngrok.io',
  'ngrok-free.app',
];

/** Check if URL matches any blocklisted exfiltration domain */
export function urlBlocklistFilter(content: string, url: string, _command: string): ContentFilterResult {
  const warnings: string[] = [];

  // Matching is case-insensitive. Hostnames and URL schemes are
  // case-insensitive (RFC 3986), so an uppercased sink like
  // https://WEBHOOK.SITE/x must not slip past the blocklist. Normalize the
  // haystack to lowercase; BLOCKLIST_DOMAINS entries are lowercase by
  // construction, so a direct compare then holds.

  // Check page URL
  const normalizedUrl = url.toLowerCase();
  for (const domain of BLOCKLIST_DOMAINS) {
    if (normalizedUrl.includes(domain)) {
      warnings.push(`Page URL matches blocklisted domain: ${domain}`);
    }
  }

  // Check for blocklisted URLs in content (links, form actions). The `i` flag
  // keeps an uppercased scheme (HTTPS://) from evading URL extraction.
  const urlPattern = /https?:\/\/[^\s"'<>]+/gi;
  const contentUrls = content.match(urlPattern) || [];
  const seenContentDomains = new Set<string>();
  for (const contentUrl of contentUrls) {
    const normalizedContentUrl = contentUrl.toLowerCase();
    for (const domain of BLOCKLIST_DOMAINS) {
      if (normalizedContentUrl.includes(domain)) {
        if (!seenContentDomains.has(domain)) {
          seenContentDomains.add(domain);
          const rawAuthority = contentUrl.replace(/^https?:\/\//i, '').split(/[/?#]/, 1)[0] || '';
          const rawHost = rawAuthority.includes('@')
            ? rawAuthority.slice(rawAuthority.lastIndexOf('@') + 1)
            : rawAuthority;
          const hostMatch = rawHost.match(new RegExp(domain.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
          const matchedDomain = hostMatch ? hostMatch[0] : domain;
          warnings.push(`Content contains blocklisted domain: ${matchedDomain}`);
        }
        break;
      }
    }
    if (seenContentDomains.size === BLOCKLIST_DOMAINS.length) break;
  }

  return { safe: warnings.length === 0, warnings };
}

// Register the built-in filter on module load
registerContentFilter(urlBlocklistFilter);
