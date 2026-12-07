/**
 * Staged overflow-release clipping oracle (in-page Canvas 2D pixel diff).
 *
 * Compares the SVG rendered normally against a cloned SVG with:
 *   1. Outer padded viewport wrapping the original <svg> at its exact original
 *      viewBox (overflow="hidden" baseline vs overflow="visible" released), so
 *      percentage geometry (width="100%", height="100%") stays identical while
 *      true viewBox-boundary clipping is revealed in the margin.
 *   2. Selective in-place clip-release for text/label/marker elements using
 *      computed styles (catching both attribute and stylesheet clip-paths) and
 *      single-parent container preservation (keeping id, opacity, filter,
 *      transforms, and paint order intact while keeping decorative shapes clipped).
 */

export interface ClipRectBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface ClipViewBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ClipViewport {
  width: number;
  height: number;
}

export interface ClipDefect {
  code: "clipped-overflow";
  severity: "high";
  message: string;
  clippedPixels: number;
}

export interface ClipReleaseResult {
  defects: ClipDefect[];
  clippedPixels: number;
  ran: boolean;
}

interface PixelRegion {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface LiveClipSpec {
  clipPath: string;
  overflowHidden: boolean;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const MAX_CANVAS_INNER_SIDE_PX = 1400;
const PIXEL_DIFF_CHANNEL_SUM = 45;
const MIN_CLIPPED_PIXELS = 8;

function computedStyleOf(el: Element): CSSStyleDeclaration {
  const view = el.ownerDocument?.defaultView || window;
  return view.getComputedStyle(el);
}

function normalizeClipPathUrl(raw: string): string {
  return raw.replace(/url\(\s*["']?[^"'#)]*(#[^"')]+)["']?\s*\)/gi, 'url("$1")');
}

async function renderSvgToImage(svgXml: string): Promise<HTMLImageElement> {
  const blob = new Blob([svgXml], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("SVG raster image decode failed"));
      img.src = url;
    });
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function getLiveClipSpec(liveEl: Element): LiveClipSpec | null {
  const cs = computedStyleOf(liveEl);
  const rawClip = cs.clipPath && cs.clipPath !== "none" ? cs.clipPath : (liveEl.getAttribute("clip-path") || "");
  const clipPath = rawClip && rawClip !== "none" ? normalizeClipPathUrl(rawClip) : "";
  const tag = liveEl.localName.toLowerCase();
  let overflowHidden = false;
  if (tag === "svg" || tag === "symbol") {
    const isClip = (v: string) => v === "hidden" || v === "clip" || v === "scroll";
    if (isClip(cs.overflow) || isClip(cs.overflowX) || isClip(cs.overflowY)) overflowHidden = true;
  } else if (tag === "foreignobject") {
    if (cs.overflow !== "visible" || cs.overflowX !== "visible" || cs.overflowY !== "visible") overflowHidden = true;
  } else if (
    cs.overflow === "hidden" ||
    cs.overflow === "clip" ||
    cs.overflowX === "hidden" ||
    cs.overflowY === "hidden" ||
    liveEl.getAttribute("overflow") === "hidden"
  ) {
    overflowHidden = true;
  }
  if (!clipPath && !overflowHidden) return null;
  return { clipPath, overflowHidden };
}

function clearClipOn(el: Element): void {
  el.removeAttribute("clip-path");
  el.removeAttribute("overflow");
  const s = (el as SVGElement).style;
  if (s) {
    s.setProperty("clip-path", "none", "important");
    s.setProperty("overflow", "visible", "important");
  }
}

function buildLockstepMap(liveRoot: Element, cloneRoot: Element): Map<Element, Element> {
  const map = new Map<Element, Element>();
  const stack: Array<[Element, Element]> = [[liveRoot, cloneRoot]];
  while (stack.length > 0) {
    const [l, c] = stack.pop()!;
    map.set(l, c);
    const lKids = l.children;
    const cKids = c.children;
    const n = Math.min(lKids.length, cKids.length);
    for (let i = n - 1; i >= 0; i--) {
      stack.push([lKids[i], cKids[i]]);
    }
  }
  return map;
}

function containsAny(node: Node, targets: Set<Element>): boolean {
  if (node.nodeType !== Node.ELEMENT_NODE) return false;
  const el = node as Element;
  if (targets.has(el)) return true;
  for (const t of targets) {
    if (el.contains(t)) return true;
  }
  return false;
}

function hasNonTextRenderedChild(anc: Element, markedSet: Set<Element>): boolean {
  for (const child of Array.from(anc.children)) {
    const tag = child.localName.toLowerCase();
    if (tag === "defs" || tag === "style" || tag === "title" || tag === "desc" || tag === "metadata") continue;
    if (!containsAny(child, markedSet)) return true;
    if (tag !== "text" && tag !== "tspan" && hasNonTextRenderedChild(child, markedSet)) return true;
  }
  return false;
}

function wrapWithClips(doc: Document, nodes: Node[], clips: LiveClipSpec[]): Element {
  let current: Node[] = nodes;
  for (let i = clips.length - 1; i >= 0; i--) {
    const spec = clips[i];
    const g = doc.createElementNS(SVG_NS, "g") as SVGGElement;
    if (spec.clipPath) g.style.setProperty("clip-path", spec.clipPath, "important");
    if (spec.overflowHidden) {
      g.setAttribute("overflow", "hidden");
      g.style.setProperty("overflow", "hidden", "important");
    }
    for (const n of current) g.appendChild(n);
    current = [g];
  }
  return current[0] as Element;
}

/**
 * Release clipping on `anc` for `markedSet` text elements while keeping `anc`
 * itself as the single parent holding its `id`, `opacity`, `filter`, `transform`,
 * and inherited paint/typography. Decorative non-marked runs stay wrapped inside
 * inner `<g>` clip wrappers at their exact paint order.
 */
function releaseContainerPreservingParent(
  anc: Element,
  markedSet: Set<Element>,
  clipMap: Map<Element, LiveClipSpec>,
  inheritedClips: LiveClipSpec[],
): void {
  const ownClip = clipMap.get(anc);
  const activeClips = ownClip ? [...inheritedClips, ownClip] : inheritedClips;
  if (ownClip) clearClipOn(anc);
  if (activeClips.length === 0 || !hasNonTextRenderedChild(anc, markedSet)) {
    for (const child of Array.from(anc.children)) {
      const tag = child.localName.toLowerCase();
      if (tag === "text" || tag === "tspan" || !containsAny(child, markedSet)) continue;
      releaseContainerPreservingParent(child, markedSet, clipMap, []);
    }
    return;
  }

  const doc = anc.ownerDocument || document;
  const children = Array.from(anc.childNodes);
  const frag = doc.createDocumentFragment();
  let nonMarkedRun: Node[] = [];
  const flushNonMarked = () => {
    if (nonMarkedRun.length === 0) return;
    const hasElement = nonMarkedRun.some((n) => n.nodeType === Node.ELEMENT_NODE);
    if (hasElement) {
      frag.appendChild(wrapWithClips(doc, nonMarkedRun, activeClips));
    } else {
      for (const n of nonMarkedRun) frag.appendChild(n);
    }
    nonMarkedRun = [];
  };

  for (const child of children) {
    if (!containsAny(child, markedSet)) {
      nonMarkedRun.push(child);
      continue;
    }
    flushNonMarked();
    frag.appendChild(child);
    if (child.nodeType === Node.ELEMENT_NODE) {
      const el = child as Element;
      const tag = el.localName.toLowerCase();
      if (tag !== "text" && tag !== "tspan") {
        const hasTransform = el.hasAttribute("transform") || (el as SVGElement).style?.transform;
        const nextClips = hasTransform ? [] : activeClips;
        releaseContainerPreservingParent(el, markedSet, clipMap, nextClips);
      }
    }
  }
  flushNonMarked();
  anc.appendChild(frag);
}

function extractMarkerIds(liveEl: Element): string[] {
  const ids: string[] = [];
  const cs = computedStyleOf(liveEl);
  const vals = [
    liveEl.getAttribute("marker-start"),
    liveEl.getAttribute("marker-mid"),
    liveEl.getAttribute("marker-end"),
    cs.markerStart,
    cs.markerMid,
    cs.markerEnd,
  ];
  for (const v of vals) {
    if (!v || v === "none") continue;
    const m = /url\(\s*["']?[^"'#)]*#([^"')]+)["']?\s*\)/i.exec(v);
    if (m && m[1]) ids.push(m[1]);
  }
  return ids;
}

function markerOverflowsViewport(liveMarker: Element): boolean {
  const cs = computedStyleOf(liveMarker);
  if (liveMarker.getAttribute("overflow") === "visible" || cs.overflow === "visible") return false;
  let vx = 0;
  let vy = 0;
  let vw = parseFloat(liveMarker.getAttribute("markerWidth") || "3");
  let vh = parseFloat(liveMarker.getAttribute("markerHeight") || "3");
  const vbAttr = liveMarker.getAttribute("viewBox");
  if (vbAttr) {
    const parts = vbAttr.trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0) {
      [vx, vy, vw, vh] = parts;
    }
  }
  if (!Number.isFinite(vw) || !Number.isFinite(vh) || vw <= 0 || vh <= 0) return false;
  const tol = Math.max(0.75, Math.min(vw, vh) * 0.12);
  for (const child of Array.from(liveMarker.querySelectorAll("*"))) {
    const gfx = child as SVGGraphicsElement;
    if (typeof gfx.getBBox !== "function") continue;
    let b: DOMRect;
    try {
      b = gfx.getBBox();
    } catch {
      continue;
    }
    if (b.width <= 0 && b.height <= 0) continue;
    const childCs = computedStyleOf(child);
    const hasStroke =
      !!childCs.stroke && childCs.stroke !== "none" && childCs.stroke !== "transparent" && childCs.stroke !== "rgba(0, 0, 0, 0)";
    const sw = hasStroke ? parseFloat(childCs.strokeWidth || "0") : 0;
    const strokePad = Number.isFinite(sw) && sw > 0 ? sw * 0.5 : 0;
    let x0 = b.x - strokePad;
    let y0 = b.y - strokePad;
    let x1 = b.x + b.width + strokePad;
    let y1 = b.y + b.height + strokePad;
    const mat = gfx.transform?.baseVal?.consolidate?.()?.matrix;
    if (mat) {
      const pts = [
        [x0, y0], [x1, y0], [x0, y1], [x1, y1],
      ].map(([px, py]) => [mat.a * px + mat.c * py + mat.e, mat.b * px + mat.d * py + mat.f]);
      x0 = Math.min(...pts.map((p) => p[0]));
      y0 = Math.min(...pts.map((p) => p[1]));
      x1 = Math.max(...pts.map((p) => p[0]));
      y1 = Math.max(...pts.map((p) => p[1]));
    }
    if (x0 < vx - tol || y0 < vy - tol || x1 > vx + vw + tol || y1 > vy + vh + tol) {
      return true;
    }
  }
  return false;
}

function applySelectiveClipRelease(
  liveSvg: SVGSVGElement,
  releasedClone: SVGSVGElement,
  svgRect: ClipRectBox,
  innerW: number,
  innerH: number,
  pad: number,
): PixelRegion[] {
  const regions: PixelRegion[] = [];
  const fullW = innerW + pad * 2;
  const fullH = innerH + pad * 2;
  const sx = innerW / Math.max(1, svgRect.width);
  const sy = innerH / Math.max(1, svgRect.height);

  const pushRegion = (el: Element, padX = 36, padY = 24) => {
    const r = el.getBoundingClientRect();
    if (!Number.isFinite(r.left) || !Number.isFinite(r.top)) return;
    if (r.width <= 0 && r.height <= 0 && r.left === 0 && r.top === 0) return;
    regions.push({
      x0: Math.max(0, Math.floor(pad + (r.left - svgRect.left) * sx) - padX),
      y0: Math.max(0, Math.floor(pad + (r.top - svgRect.top) * sy) - padY),
      x1: Math.min(fullW - 1, Math.ceil(pad + (r.right - svgRect.left) * sx) + padX),
      y1: Math.min(fullH - 1, Math.ceil(pad + (r.bottom - svgRect.top) * sy) + padY),
    });
  };

  const liveToClone = buildLockstepMap(liveSvg, releasedClone);
  const markedTexts = new Set<Element>();
  const clipMap = new Map<Element, LiveClipSpec>();
  const topClippedAncestors = new Set<Element>();

  for (const liveT of Array.from(liveSvg.querySelectorAll("text"))) {
    const cloneT = liveToClone.get(liveT);
    if (!cloneT) continue;
    if (getLiveClipSpec(liveT)) {
      clearClipOn(cloneT);
      pushRegion(liveT);
    }
    let highestClippedClone: Element | null = null;
    let cur: Element | null = liveT.parentElement;
    while (cur && cur !== liveSvg) {
      const spec = getLiveClipSpec(cur);
      if (spec) {
        const cloneAnc = liveToClone.get(cur);
        if (cloneAnc) {
          clipMap.set(cloneAnc, spec);
          highestClippedClone = cloneAnc;
        }
      }
      cur = cur.parentElement;
    }
    if (highestClippedClone) {
      markedTexts.add(cloneT);
      topClippedAncestors.add(highestClippedClone);
      pushRegion(liveT);
    }
  }

  // Filter to outermost clipped ancestors so nested ones are processed top-down once.
  const roots = Array.from(topClippedAncestors).filter((el) => {
    let p = el.parentElement;
    while (p && p !== releasedClone) {
      if (topClippedAncestors.has(p)) return false;
      p = p.parentElement;
    }
    return true;
  });
  for (const anc of roots) {
    releaseContainerPreservingParent(anc, markedTexts, clipMap, []);
  }

  const overflowingMarkerIds = new Set<string>();
  for (const liveM of Array.from(liveSvg.querySelectorAll("marker"))) {
    if (!markerOverflowsViewport(liveM)) continue;
    const id = liveM.getAttribute("id");
    if (id) overflowingMarkerIds.add(id);
    const cloneM = liveToClone.get(liveM);
    if (cloneM) {
      cloneM.setAttribute("overflow", "visible");
      const ms = (cloneM as SVGElement).style;
      if (ms) ms.setProperty("overflow", "visible", "important");
    }
  }

  for (const [liveEl, cloneEl] of liveToClone.entries()) {
    if (liveEl === liveSvg) continue;
    const refs = extractMarkerIds(liveEl);
    if (refs.length === 0) continue;
    const clipped = getLiveClipSpec(liveEl) !== null;
    if (clipped) clearClipOn(cloneEl);
    const hasOverflowingMarker = refs.some((id) => overflowingMarkerIds.has(id));
    if (clipped || hasOverflowingMarker) {
      pushRegion(liveEl, 64, 64);
    }
  }
  return regions;
}

function wrapInPaddedViewport(
  innerClone: SVGSVGElement,
  vb: ClipViewBox,
  vpW: number,
  vpH: number,
  vpPadX: number,
  vpPadY: number,
  fullW: number,
  fullH: number,
  overflow: "hidden" | "visible",
): SVGSVGElement {
  const doc = innerClone.ownerDocument || document;
  const outer = doc.createElementNS(SVG_NS, "svg") as SVGSVGElement;
  outer.setAttribute("xmlns", SVG_NS);
  outer.setAttribute(
    "viewBox",
    (-vpPadX) + " " + (-vpPadY) + " " + (vpW + vpPadX * 2) + " " + (vpH + vpPadY * 2),
  );
  outer.setAttribute("width", String(fullW));
  outer.setAttribute("height", String(fullH));
  outer.setAttribute("preserveAspectRatio", "none");
  outer.style.setProperty("overflow", "visible", "important");

  innerClone.setAttribute("x", "0");
  innerClone.setAttribute("y", "0");
  innerClone.setAttribute("width", String(vpW));
  innerClone.setAttribute("height", String(vpH));
  innerClone.setAttribute("viewBox", vb.x + " " + vb.y + " " + vb.width + " " + vb.height);
  innerClone.setAttribute("overflow", overflow);
  innerClone.style.removeProperty("width");
  innerClone.style.removeProperty("height");
  innerClone.style.removeProperty("max-width");
  innerClone.style.setProperty("overflow", overflow, "important");

  outer.appendChild(innerClone);
  return outer;
}

function diffCanvases(
  dN: Uint8ClampedArray,
  dR: Uint8ClampedArray,
  fullW: number,
  fullH: number,
  innerW: number,
  innerH: number,
  pad: number,
  localRegions: PixelRegion[],
): { marginDiff: number; internalDiff: number; sides: string[] } {
  const ox0 = pad - 2;
  const oy0 = pad - 2;
  const ox1 = pad + innerW + 2;
  const oy1 = pad + innerH + 2;
  let marginDiff = 0;
  let internalDiff = 0;
  let leftHits = 0;
  let rightHits = 0;
  let topHits = 0;
  let bottomHits = 0;

  for (let y = 0; y < fullH; y++) {
    for (let x = 0; x < fullW; x++) {
      const outside = x < ox0 || x > ox1 || y < oy0 || y > oy1;
      let insideLocal = false;
      if (!outside && localRegions.length > 0) {
        for (const reg of localRegions) {
          if (x >= reg.x0 && x <= reg.x1 && y >= reg.y0 && y <= reg.y1) {
            insideLocal = true;
            break;
          }
        }
      }
      if (!outside && !insideLocal) continue;
      const idx = (y * fullW + x) * 4;
      const aN = dN[idx + 3];
      const aR = dR[idx + 3];
      const delta =
        (Math.abs(dN[idx] * aN - dR[idx] * aR) +
          Math.abs(dN[idx + 1] * aN - dR[idx + 1] * aR) +
          Math.abs(dN[idx + 2] * aN - dR[idx + 2] * aR)) / 255 +
        Math.abs(aN - aR);
      if (delta <= PIXEL_DIFF_CHANNEL_SUM) continue;
      if (outside) {
        marginDiff++;
        if (x < ox0) leftHits++;
        if (x > ox1) rightHits++;
        if (y < oy0) topHits++;
        if (y > oy1) bottomHits++;
      } else {
        internalDiff++;
      }
    }
  }

  const sides: string[] = [];
  if (leftHits > 0) sides.push("left");
  if (rightHits > 0) sides.push("right");
  if (topHits > 0) sides.push("top");
  if (bottomHits > 0) sides.push("bottom");
  return { marginDiff, internalDiff, sides };
}

export async function runStagedClipRelease(
  svg: SVGSVGElement,
  vb: ClipViewBox,
  svgRect: ClipRectBox,
  releasePadPx: number,
  viewport?: ClipViewport,
): Promise<ClipReleaseResult> {
  const vpW = viewport && viewport.width > 0 ? viewport.width : vb.width;
  const vpH = viewport && viewport.height > 0 ? viewport.height : vb.height;
  const scale = Math.min(1, MAX_CANVAS_INNER_SIDE_PX / Math.max(vpW, vpH));
  const innerW = Math.max(16, Math.round(vpW * scale));
  const innerH = Math.max(16, Math.round(vpH * scale));
  const pad = Math.max(16, Math.min(48, Math.round(releasePadPx * scale)));
  const fullW = innerW + pad * 2;
  const fullH = innerH + pad * 2;
  const vpPadX = (pad / innerW) * vpW;
  const vpPadY = (pad / innerH) * vpH;

  const normalInner = svg.cloneNode(true) as SVGSVGElement;
  const releasedInner = svg.cloneNode(true) as SVGSVGElement;
  const localRegions = applySelectiveClipRelease(svg, releasedInner, svgRect, innerW, innerH, pad);

  const normalWrapped = wrapInPaddedViewport(normalInner, vb, vpW, vpH, vpPadX, vpPadY, fullW, fullH, "hidden");
  const releasedWrapped = wrapInPaddedViewport(releasedInner, vb, vpW, vpH, vpPadX, vpPadY, fullW, fullH, "visible");

  const serializer = new XMLSerializer();
  const [normalImg, releasedImg] = await Promise.all([
    renderSvgToImage(serializer.serializeToString(normalWrapped)),
    renderSvgToImage(serializer.serializeToString(releasedWrapped)),
  ]);

  const cNormal = document.createElement("canvas");
  cNormal.width = fullW;
  cNormal.height = fullH;
  const ctxN = cNormal.getContext("2d", { willReadFrequently: true });
  const cReleased = document.createElement("canvas");
  cReleased.width = fullW;
  cReleased.height = fullH;
  const ctxR = cReleased.getContext("2d", { willReadFrequently: true });
  if (!ctxN || !ctxR) return { defects: [], clippedPixels: 0, ran: false };

  ctxN.drawImage(normalImg, 0, 0, fullW, fullH);
  ctxR.drawImage(releasedImg, 0, 0, fullW, fullH);

  const dN = ctxN.getImageData(0, 0, fullW, fullH).data;
  const dR = ctxR.getImageData(0, 0, fullW, fullH).data;
  const { marginDiff, internalDiff, sides } = diffCanvases(
    dN, dR, fullW, fullH, innerW, innerH, pad, localRegions,
  );

  const defects: ClipDefect[] = [];
  if (marginDiff >= MIN_CLIPPED_PIXELS) {
    defects.push({
      code: "clipped-overflow",
      severity: "high",
      message: "Staged overflow-release revealed " + marginDiff + " clipped pixels outside viewBox (" + sides.join(", ") + ")",
      clippedPixels: marginDiff,
    });
  }
  if (internalDiff >= MIN_CLIPPED_PIXELS) {
    defects.push({
      code: "clipped-overflow",
      severity: "high",
      message: "Selective clip-release revealed " + internalDiff + " clipped pixels inside text/marker containers",
      clippedPixels: internalDiff,
    });
  }
  return { defects, clippedPixels: marginDiff + internalDiff, ran: true };
}
