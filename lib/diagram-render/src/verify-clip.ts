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
 *      order-preserving ancestor splitting (preserving inherited paint, fonts,
 *      transforms, and z-order while keeping decorative artwork clipped).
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

const SVG_NS = "http://www.w3.org/2000/svg";
const MAX_CANVAS_INNER_SIDE_PX = 1400;
const PIXEL_DIFF_CHANNEL_SUM = 45;
const MIN_CLIPPED_PIXELS = 8;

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

function hasEffectiveClip(liveEl: Element): boolean {
  const cs = getComputedStyle(liveEl);
  if (cs.clipPath && cs.clipPath !== "none") return true;
  if (liveEl.hasAttribute("clip-path")) return true;
  const tag = liveEl.localName.toLowerCase();
  if (tag === "svg" || tag === "symbol" || tag === "foreignobject") {
    if (cs.overflow !== "visible" || cs.overflowX !== "visible" || cs.overflowY !== "visible") return true;
  } else if (
    cs.overflow === "hidden" ||
    cs.overflow === "clip" ||
    cs.overflowX === "hidden" ||
    cs.overflowY === "hidden" ||
    liveEl.getAttribute("overflow") === "hidden"
  ) {
    return true;
  }
  return false;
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

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function rewriteIdSelectorsInStyles(root: SVGSVGElement, id: string, attrVal: string): void {
  const re = new RegExp("#" + escapeRegExp(id) + "(?![A-Za-z0-9_-])", "g");
  const replacement = '[data-gstack-split-id="' + attrVal + '"]';
  for (const styleEl of Array.from(root.querySelectorAll("style"))) {
    const css = styleEl.textContent || "";
    if (!css.includes("#" + id)) continue;
    let out = "";
    let cursor = 0;
    const urlRe = /url\([^)]*\)/gi;
    let m: RegExpExecArray | null;
    while ((m = urlRe.exec(css)) !== null) {
      out += css.slice(cursor, m.index).replace(re, replacement);
      out += m[0];
      cursor = m.index + m[0].length;
    }
    out += css.slice(cursor).replace(re, replacement);
    styleEl.textContent = out;
  }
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

function makeTwinShell(anc: Element, unclipped: boolean, splitIdAttr: string | null): Element {
  const twin = anc.cloneNode(false) as Element;
  if (splitIdAttr) {
    twin.removeAttribute("id");
    twin.setAttribute("data-gstack-split-id", splitIdAttr);
  }
  if (unclipped) clearClipOn(twin);
  return twin;
}

function splitAncestorInPlace(
  root: SVGSVGElement,
  anc: Element,
  markedSet: Set<Element>,
  unclipMarkedTwin: boolean,
  splitSeq: { n: number },
): void {
  if (!hasNonTextRenderedChild(anc, markedSet)) {
    if (unclipMarkedTwin) clearClipOn(anc);
    return;
  }
  const parent = anc.parentNode;
  if (!parent) {
    if (unclipMarkedTwin) clearClipOn(anc);
    return;
  }

  const origId = anc.getAttribute("id");
  const splitIdAttr = origId ? "s" + String(++splitSeq.n) : null;
  if (origId && splitIdAttr) {
    rewriteIdSelectorsInStyles(root, origId, splitIdAttr);
  }

  const frag = document.createDocumentFragment();
  let currentClippable: Element | null = null;
  const flushClippable = () => {
    if (currentClippable) {
      frag.appendChild(currentClippable);
      currentClippable = null;
    }
  };

  for (const child of Array.from(anc.childNodes)) {
    if (containsAny(child, markedSet)) {
      flushClippable();
      const markedTwin = makeTwinShell(anc, unclipMarkedTwin, splitIdAttr);
      markedTwin.appendChild(child);
      frag.appendChild(markedTwin);
    } else {
      if (!currentClippable) currentClippable = makeTwinShell(anc, false, splitIdAttr);
      currentClippable.appendChild(child);
    }
  }
  flushClippable();
  parent.replaceChild(frag, anc);
}

function elementDepth(el: Element, stopAt: Element): number {
  let d = 0;
  let cur: Element | null = el;
  while (cur && cur !== stopAt) {
    d++;
    cur = cur.parentElement;
  }
  return d;
}

function extractMarkerIds(liveEl: Element): string[] {
  const ids: string[] = [];
  const cs = getComputedStyle(liveEl);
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
    const m = /url\(\s*["']?#([^"')]+)["']?\s*\)/i.exec(v);
    if (m && m[1]) ids.push(m[1]);
  }
  return ids;
}

function markerOverflowsViewport(liveMarker: Element): boolean {
  const cs = getComputedStyle(liveMarker);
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
    let x0 = b.x;
    let y0 = b.y;
    let x1 = b.x + b.width;
    let y1 = b.y + b.height;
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
  const splitAncestors = new Set<Element>();
  const clippedSet = new Set<Element>();

  for (const liveT of Array.from(liveSvg.querySelectorAll("text"))) {
    const cloneT = liveToClone.get(liveT);
    if (!cloneT) continue;
    if (hasEffectiveClip(liveT)) {
      clearClipOn(cloneT);
      pushRegion(liveT);
    }
    const chain: Element[] = [];
    let lastClippedIdx = -1;
    let cur: Element | null = liveT.parentElement;
    while (cur && cur !== liveSvg) {
      const cloneAnc = liveToClone.get(cur);
      if (cloneAnc) {
        chain.push(cloneAnc);
        if (hasEffectiveClip(cur)) {
          clippedSet.add(cloneAnc);
          lastClippedIdx = chain.length - 1;
        }
      }
      cur = cur.parentElement;
    }
    if (lastClippedIdx >= 0) {
      for (let k = 0; k <= lastClippedIdx; k++) splitAncestors.add(chain[k]);
      markedTexts.add(cloneT);
      pushRegion(liveT);
    }
  }

  const orderedAncestors = Array.from(splitAncestors).sort(
    (a, b) => elementDepth(b, releasedClone) - elementDepth(a, releasedClone),
  );
  const splitSeq = { n: 0 };
  for (const anc of orderedAncestors) {
    if (!releasedClone.contains(anc)) continue;
    splitAncestorInPlace(releasedClone, anc, markedTexts, clippedSet.has(anc), splitSeq);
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
    const clipped = hasEffectiveClip(liveEl);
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
  vbPadX: number,
  vbPadY: number,
  fullW: number,
  fullH: number,
  overflow: "hidden" | "visible",
): SVGSVGElement {
  const outer = document.createElementNS(SVG_NS, "svg") as SVGSVGElement;
  outer.setAttribute("xmlns", SVG_NS);
  outer.setAttribute(
    "viewBox",
    (vb.x - vbPadX) + " " + (vb.y - vbPadY) + " " + (vb.width + vbPadX * 2) + " " + (vb.height + vbPadY * 2),
  );
  outer.setAttribute("width", String(fullW));
  outer.setAttribute("height", String(fullH));
  outer.setAttribute("preserveAspectRatio", "none");
  outer.style.setProperty("overflow", "visible", "important");

  innerClone.setAttribute("x", String(vb.x));
  innerClone.setAttribute("y", String(vb.y));
  innerClone.setAttribute("width", String(vb.width));
  innerClone.setAttribute("height", String(vb.height));
  innerClone.setAttribute("viewBox", vb.x + " " + vb.y + " " + vb.width + " " + vb.height);
  innerClone.setAttribute("preserveAspectRatio", "none");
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
      const delta =
        Math.abs(dN[idx] - dR[idx]) +
        Math.abs(dN[idx + 1] - dR[idx + 1]) +
        Math.abs(dN[idx + 2] - dR[idx + 2]);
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
): Promise<ClipReleaseResult> {
  const scale = Math.min(1, MAX_CANVAS_INNER_SIDE_PX / Math.max(vb.width, vb.height));
  const innerW = Math.max(16, Math.round(vb.width * scale));
  const innerH = Math.max(16, Math.round(vb.height * scale));
  const pad = Math.max(16, Math.min(48, Math.round(releasePadPx * scale)));
  const fullW = innerW + pad * 2;
  const fullH = innerH + pad * 2;
  const vbPadX = (pad / innerW) * vb.width;
  const vbPadY = (pad / innerH) * vb.height;

  const normalInner = svg.cloneNode(true) as SVGSVGElement;
  const releasedInner = svg.cloneNode(true) as SVGSVGElement;
  const localRegions = applySelectiveClipRelease(svg, releasedInner, svgRect, innerW, innerH, pad);

  const normalWrapped = wrapInPaddedViewport(normalInner, vb, vbPadX, vbPadY, fullW, fullH, "hidden");
  const releasedWrapped = wrapInPaddedViewport(releasedInner, vb, vbPadX, vbPadY, fullW, fullH, "visible");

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

  ctxN.fillStyle = "#ffffff";
  ctxN.fillRect(0, 0, fullW, fullH);
  ctxN.drawImage(normalImg, 0, 0, fullW, fullH);

  ctxR.fillStyle = "#ffffff";
  ctxR.fillRect(0, 0, fullW, fullH);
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
