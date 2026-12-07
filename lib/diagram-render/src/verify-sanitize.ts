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
  "animate", "animatetransform", "animatemotion", "animatecolor", "set", "mpath",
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

const ISOLATED_STAGE_SRCDOC =
  '<!doctype html><html><head><meta charset="utf-8">' +
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; script-src 'none';">` +
  '<style>html,body{margin:0;padding:0;background:#fff;overflow:visible;font-family:Helvetica,"Liberation Sans",Arial,sans-serif;}</style>' +
  "</head><body></body></html>";

/**
 * Mount a sanitized SVG into a hidden sandboxed iframe whose Content-Security-Policy
 * enforces offline isolation (no scripts, no network requests for CSS/images/fonts)
 * at the browser engine level.
 */
export async function mountIsolatedSvgStage(
  root: Element,
  stageW: number,
  stageH: number,
  stageId: string,
): Promise<{ adopted: SVGSVGElement; cleanup: () => void }> {
  const iframe = document.createElement("iframe");
  iframe.id = stageId;
  iframe.setAttribute("sandbox", "allow-same-origin");
  iframe.style.cssText =
    "position:fixed;left:-100000px;top:0;border:0;margin:0;padding:0;pointer-events:none;overflow:visible;background:#fff;" +
    `width:${stageW}px;height:${stageH}px;`;
  const loaded = new Promise<void>((resolve, reject) => {
    iframe.onload = () => resolve();
    iframe.onerror = () => reject(new Error("isolated verification stage failed to load"));
  });
  iframe.srcdoc = ISOLATED_STAGE_SRCDOC;
  document.body.appendChild(iframe);
  try {
    await loaded;
    const frameDoc = iframe.contentDocument;
    const frameWin = iframe.contentWindow;
    if (!frameDoc || !frameWin || !frameDoc.body) {
      throw new Error("isolated verification stage document unavailable");
    }
    const adopted = frameDoc.importNode(root, true) as unknown as SVGSVGElement;
    adopted.setAttribute("width", String(stageW));
    adopted.setAttribute("height", String(stageH));
    adopted.style.width = `${stageW}px`;
    adopted.style.height = `${stageH}px`;
    adopted.style.maxWidth = "none";
    frameDoc.body.appendChild(adopted);

    await new Promise<void>((resolve) => frameWin.requestAnimationFrame(() => resolve()));
    if (frameDoc.fonts && frameDoc.fonts.ready) await frameDoc.fonts.ready;
    await new Promise<void>((resolve) => frameWin.requestAnimationFrame(() => resolve()));

    return { adopted, cleanup: () => iframe.remove() };
  } catch (err) {
    iframe.remove();
    throw err;
  }
}
