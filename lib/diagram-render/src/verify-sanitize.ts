/**
 * Offline SVG DOM sanitizer and output string/defect caps for verify-svg.
 *
 * Runs on the inert DOMParser XML tree BEFORE mounting into the renderer
 * document so standalone SVGs cannot execute scripts/event handlers or trigger
 * external network requests while preserving local fragment references (#id)
 * and inline data:image/ / data:font/ resources (e.g. Excalifont).
 */

export const MAX_REPORTED_DEFECTS = 100;
const MAX_ELEMENT_LABEL_CHARS = 64;
const MAX_TEXT_SNIPPET_CHARS = 80;
const MAX_MESSAGE_CHARS = 200;

const BLOCKED_TAGS = new Set([
  "script", "iframe", "object", "embed", "applet", "audio", "video",
  "source", "track", "link", "meta", "base",
]);

const URL_ATTRS = new Set([
  "href", "xlink:href", "src", "action", "formaction", "poster",
  "data", "codebase", "background", "cite", "longdesc", "ping",
]);

const CSS_URL_ATTRS = new Set([
  "style", "fill", "stroke", "filter", "mask", "clip-path",
  "marker-start", "marker-mid", "marker-end", "cursor", "shape-inside",
]);

const SAFE_DATA_PREFIX = /^data:(?:image\/(?:png|jpe?g|gif|webp|avif|bmp|svg\+xml)|font\/|application\/(?:x-)?font-)/i;

export function isSafeOfflineUrl(raw: string): boolean {
  const cleaned = raw.replace(/[\x00-\x20\x7f]+/g, "").trim();
  if (!cleaned) return true;
  if (cleaned.startsWith("#")) return true;
  return SAFE_DATA_PREFIX.test(cleaned);
}

export function sanitizeCssText(css: string): string {
  let out = css.replace(/@import\b[^;]*(?:;|$)/gi, "");
  out = out.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi, (match, q1, q2, bare) => {
    const target = (q1 ?? q2 ?? bare ?? "").trim();
    return isSafeOfflineUrl(target) ? match : "none";
  });
  return out;
}

function sanitizeElementAttrs(el: Element): void {
  const attrs = Array.from(el.attributes);
  for (const attr of attrs) {
    const name = attr.name.toLowerCase();
    const local = attr.localName.toLowerCase();
    if (local.startsWith("on") || name === "xml:base" || local === "srcset" || local === "imagesrcset") {
      el.removeAttributeNode(attr);
      continue;
    }
    if (URL_ATTRS.has(name) || URL_ATTRS.has(local)) {
      if (!isSafeOfflineUrl(attr.value)) el.removeAttributeNode(attr);
      continue;
    }
    if (CSS_URL_ATTRS.has(name) || CSS_URL_ATTRS.has(local)) {
      const cleaned = sanitizeCssText(attr.value);
      if (cleaned !== attr.value) el.setAttribute(attr.name, cleaned);
    }
  }
}

export function sanitizeSvgDom(root: Element): void {
  sanitizeElementAttrs(root);
  const stack: Element[] = [root];
  while (stack.length > 0) {
    const parent = stack.pop()!;
    const children = Array.from(parent.childNodes);
    for (const node of children) {
      if (node.nodeType === Node.PROCESSING_INSTRUCTION_NODE) {
        parent.removeChild(node);
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const el = node as Element;
      const tag = el.localName.toLowerCase();
      if (BLOCKED_TAGS.has(tag)) {
        parent.removeChild(el);
        continue;
      }
      sanitizeElementAttrs(el);
      if (tag === "style" && el.textContent) {
        const cleaned = sanitizeCssText(el.textContent);
        if (cleaned !== el.textContent) el.textContent = cleaned;
      }
      stack.push(el);
    }
  }
}

export function capSafeText(s: string, maxLen: number): string {
  const cleaned = s
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/═══/g, "===")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, Math.max(0, maxLen - 1)) + "…";
}

export function capElementLabel(label: string): string {
  return capSafeText(label, MAX_ELEMENT_LABEL_CHARS);
}

export function capDefectFields<T extends { message: string; element?: string; text?: string }>(defect: T): T {
  return {
    ...defect,
    message: capSafeText(defect.message, MAX_MESSAGE_CHARS),
    ...(defect.element !== undefined ? { element: capElementLabel(defect.element) } : {}),
    ...(defect.text !== undefined ? { text: capSafeText(defect.text, MAX_TEXT_SNIPPET_CHARS) } : {}),
  };
}
