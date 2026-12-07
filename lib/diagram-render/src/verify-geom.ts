/**
 * Shared types, pure box geometry, and SVG DOM predicate helpers for verify-svg.
 */
import type { ClipRectBox } from "./verify-clip";
import { capElementLabel } from "./verify-sanitize";

export type VerifyStatus = "pass" | "fail" | "skipped" | "error";

export type VerifyDefectCode =
  | "out-of-viewbox"
  | "clipped-overflow"
  | "text-overflow"
  | "sibling-collision"
  | "cluster-label-collision"
  | "zero-area-node";

export interface VerifyBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface VerifyDefect {
  code: VerifyDefectCode;
  severity: "high" | "medium";
  message: string;
  element?: string;
  text?: string;
  overflowPx?: number;
  clippedPixels?: number;
  box?: VerifyBox;
}

export interface VerifyDiagramOptions {
  targetWidthPx?: number;
  maxPixels?: number;
  releasePadPx?: number;
  tolerancePx?: number;
}

export interface VerifyDiagramReport {
  status: VerifyStatus;
  reason?: "too_large" | "invalid_svg" | "canvas_unavailable" | "clip_check_unavailable";
  viewBox: { x: number; y: number; width: number; height: number };
  rasterPixels: number;
  maxPixels: number;
  durationMs: number;
  defects: VerifyDefect[];
  metrics: {
    elementsChecked: number;
    nodesChecked: number;
    textsChecked: number;
    clustersChecked: number;
    clipReleasePixels: number;
    clipReleaseRan: boolean;
    totalDefects?: number;
    truncatedDefects?: number;
    countIsLowerBound?: boolean;
  };
}

export interface ClosedBoxEntry {
  el: Element;
  box: ClipRectBox;
  hasText: boolean;
}

export const round1 = (n: number): number => Math.round(n * 10) / 10;

export function computedStyleOf(el: Element): CSSStyleDeclaration {
  return (el.ownerDocument?.defaultView || window).getComputedStyle(el);
}

export function toRectBox(r: DOMRect): ClipRectBox {
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
}

export function toVerifyBox(b: ClipRectBox, origin: ClipRectBox): VerifyBox {
  return { x: round1(b.left - origin.left), y: round1(b.top - origin.top), width: round1(b.width), height: round1(b.height) };
}

export function boxUnion(boxes: ClipRectBox[]): ClipRectBox | null {
  if (boxes.length === 0) return null;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const b of boxes) {
    if (b.left < left) left = b.left;
    if (b.top < top) top = b.top;
    if (b.right > right) right = b.right;
    if (b.bottom > bottom) bottom = b.bottom;
  }
  return { left, top, right, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

export function isContainedIn(inner: ClipRectBox, outer: ClipRectBox, margin = 4): boolean {
  return (
    inner.left >= outer.left - margin &&
    inner.right <= outer.right + margin &&
    inner.top >= outer.top - margin &&
    inner.bottom <= outer.bottom + margin
  );
}

export function isStrictlyContainedContainer(inner: ClipRectBox, outer: ClipRectBox, margin = 4): boolean {
  if (!isContainedIn(inner, outer, margin)) return false;
  return Math.max(1, outer.width * outer.height) > Math.max(1, inner.width * inner.height) * 1.35;
}

export function intersectionDims(a: ClipRectBox, b: ClipRectBox): { w: number; h: number } {
  return {
    w: Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)),
    h: Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)),
  };
}

export function parseSvgLength(raw: string | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.endsWith("%")) return null;
  const m = trimmed.match(/^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px|pt|pc|in|cm|mm)?$/i);
  if (!m) return null;
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return null;
  const unit = (m[2] ?? "px").toLowerCase();
  if (unit === "pt") return value * (96 / 72);
  if (unit === "pc") return value * 16;
  if (unit === "in") return value * 96;
  if (unit === "cm") return value * (96 / 2.54);
  if (unit === "mm") return value * (96 / 25.4);
  return value;
}

export function parseSvgDimensions(svg: Element): {
  viewBox: { x: number; y: number; width: number; height: number };
  explicitWidth: number | null;
  explicitHeight: number | null;
} {
  const explicitWidth = parseSvgLength(svg.getAttribute("width"));
  const explicitHeight = parseSvgLength(svg.getAttribute("height"));
  const vbAttr = svg.getAttribute("viewBox");
  if (vbAttr) {
    const parts = vbAttr.trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0) {
      return { viewBox: { x: parts[0], y: parts[1], width: parts[2], height: parts[3] }, explicitWidth, explicitHeight };
    }
  }
  return {
    viewBox: { x: 0, y: 0, width: explicitWidth && explicitWidth > 0 ? explicitWidth : 0, height: explicitHeight && explicitHeight > 0 ? explicitHeight : 0 },
    explicitWidth,
    explicitHeight,
  };
}

export function elementTagLabel(el: Element): string {
  const tag = el.localName.toLowerCase();
  const id = el.getAttribute("id");
  const cls = (el.getAttribute("class") || "").trim().split(/\s+/).filter(Boolean).slice(0, 2).join(".");
  const raw = id ? `${tag}#${id}` : cls ? `${tag}.${cls}` : tag;
  return capElementLabel(raw);
}

export function isHiddenElement(el: Element): boolean {
  if (el.closest("defs, clipPath, mask, marker, symbol, pattern, metadata, title, desc, style")) return true;
  let cur: Element | null = el;
  while (cur) {
    if (cur.getAttribute("display") === "none") return true;
    const cs = computedStyleOf(cur);
    if (cs.display === "none" || parseFloat(cs.opacity) === 0) return true;
    if (cur === el && cs.visibility === "hidden") return true;
    if (!cur.parentElement || cur.parentElement.localName.toLowerCase() === "body") break;
    cur = cur.parentElement;
  }
  return false;
}

export function isTransparentPaint(paint: string): boolean {
  return !paint || paint === "none" || paint === "transparent" || paint === "rgba(0, 0, 0, 0)";
}

export function hasVisiblePaint(el: Element): boolean {
  const tag = el.localName.toLowerCase();
  if (tag === "text" || tag === "tspan" || tag === "foreignobject" || tag === "image") return true;
  const cs = computedStyleOf(el);
  return !isTransparentPaint(cs.fill) || (!isTransparentPaint(cs.stroke) && parseFloat(cs.strokeWidth) > 0);
}

export function isTextOrArrowElement(el: Element): boolean {
  const tag = el.localName.toLowerCase();
  if (tag === "text" || tag === "tspan" || tag === "foreignobject" || tag === "marker") return true;
  if (el.closest("g.label, g.nodeLabel, g.edgeLabel, g.cluster-label")) return true;
  const cs = computedStyleOf(el);
  return (
    el.hasAttribute("marker-end") ||
    el.hasAttribute("marker-start") ||
    el.hasAttribute("marker-mid") ||
    (!!cs.markerEnd && cs.markerEnd !== "none") ||
    (!!cs.markerStart && cs.markerStart !== "none")
  );
}

export function hasDecorativeClipOrMask(el: Element, svg: SVGSVGElement): boolean {
  if (isTextOrArrowElement(el)) return false;
  let cur: Element | null = el;
  while (cur && cur !== svg) {
    const cs = computedStyleOf(cur);
    const clipVal = cur.getAttribute("clip-path") || cs.clipPath;
    const maskVal = cur.getAttribute("mask") || cs.mask;
    if ((clipVal && clipVal !== "none") || (maskVal && maskVal !== "none")) return true;
    cur = cur.parentElement;
  }
  return false;
}

export function isDecorativeShadow(el: Element): boolean {
  const cs = computedStyleOf(el);
  return parseFloat(cs.opacity) < 0.35 || (!!cs.filter && cs.filter !== "none") || el.getAttribute("data-decorative") === "true";
}

export function isScaffoldingEmptyRect(el: Element): boolean {
  if (el.localName.toLowerCase() !== "rect") return false;
  const cls = el.getAttribute("class") || "";
  if (cls.includes("background") || cls.includes("labelBkg")) return true;
  if (el.closest("g.edgeLabel, g.label, g.cluster-label")) {
    return el.getAttribute("width") !== "0" && el.getAttribute("height") !== "0";
  }
  return false;
}

/** In SVG, only hidden, clip, and scroll clip a viewport (visible and auto do not). */
export function isClippingOverflow(val: string | null | undefined): boolean {
  return val === "hidden" || val === "clip" || val === "scroll";
}

interface Mat2D {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

function mulMat2d(m1: Mat2D, m2: Mat2D): Mat2D {
  return {
    a: m1.a * m2.a + m1.c * m2.b,
    b: m1.b * m2.a + m1.d * m2.b,
    c: m1.a * m2.c + m1.c * m2.d,
    d: m1.b * m2.c + m1.d * m2.d,
    e: m1.a * m2.e + m1.c * m2.f + m1.e,
    f: m1.b * m2.e + m1.d * m2.f + m1.f,
  };
}

function invMat2d(m: Mat2D): Mat2D | null {
  const det = m.a * m.d - m.b * m.c;
  if (!Number.isFinite(det) || Math.abs(det) <= 1e-9) return null;
  return {
    a: m.d / det,
    b: -m.b / det,
    c: -m.c / det,
    d: m.a / det,
    e: (m.c * m.f - m.d * m.e) / det,
    f: (m.b * m.e - m.a * m.f) / det,
  };
}

function viewBoxToViewportMatrix(ns: SVGSVGElement, vw: number, vh: number): Mat2D | null {
  const vbAttr = ns.getAttribute("viewBox");
  if (!vbAttr) return null;
  const parts = vbAttr.trim().split(/[\s,]+/).map(Number);
  if (parts.length !== 4 || !parts.every(Number.isFinite) || parts[2] <= 0 || parts[3] <= 0) return null;
  const [vbX, vbY, vbW, vbH] = parts;
  const parTokens = (ns.getAttribute("preserveAspectRatio") || "xMidYMid meet").trim().split(/\s+/);
  const offset = parTokens[0] === "defer" ? 1 : 0;
  const align = parTokens[offset] || "xMidYMid";
  const meetOrSlice = parTokens[offset + 1] || "meet";
  if (align === "none") {
    const sx = vw / vbW;
    const sy = vh / vbH;
    return { a: sx, b: 0, c: 0, d: sy, e: -vbX * sx, f: -vbY * sy };
  }
  const scale = meetOrSlice === "slice" ? Math.max(vw / vbW, vh / vbH) : Math.min(vw / vbW, vh / vbH);
  const alignX = align.startsWith("xMin") ? 0 : align.startsWith("xMax") ? 1 : 0.5;
  const alignY = align.endsWith("YMin") ? 0 : align.endsWith("YMax") ? 1 : 0.5;
  return { a: scale, b: 0, c: 0, d: scale, e: (vw - vbW * scale) * alignX - vbX * scale, f: (vh - vbH * scale) * alignY - vbY * scale };
}

function nestedSvgViewportMatrix(ns: SVGSVGElement, vw: number, vh: number): Mat2D | null {
  if (typeof ns.getScreenCTM !== "function") return null;
  const raw = ns.getScreenCTM();
  if (!raw) return null;
  const nsCtm: Mat2D = { a: raw.a, b: raw.b, c: raw.c, d: raw.d, e: raw.e, f: raw.f };
  const vbMat = viewBoxToViewportMatrix(ns, vw, vh);
  if (!vbMat) return nsCtm;
  const invVb = invMat2d(vbMat);
  return invVb ? mulMat2d(nsCtm, invVb) : null;
}

interface Bounds2D {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

function projectPoints(pts: ReadonlyArray<readonly [number, number]>, m: Mat2D): Bounds2D {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const [px, py] of pts) {
    const x = m.a * px + m.c * py + m.e;
    const y = m.b * px + m.d * py + m.f;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return { minX, maxX, minY, maxY };
}

function transformedShapeBounds(el: Element, m: Mat2D): Bounds2D | null {
  const tag = el.localName.toLowerCase();
  if (tag === "circle") {
    const c = el as SVGCircleElement;
    const r = c.r?.baseVal?.value;
    if (!Number.isFinite(r) || r < 0) return null;
    const cx = c.cx?.baseVal?.value ?? 0;
    const cy = c.cy?.baseVal?.value ?? 0;
    const ux = m.a * cx + m.c * cy + m.e;
    const uy = m.b * cx + m.d * cy + m.f;
    const hx = Math.hypot(m.a * r, m.c * r);
    const hy = Math.hypot(m.b * r, m.d * r);
    return { minX: ux - hx, maxX: ux + hx, minY: uy - hy, maxY: uy + hy };
  }
  if (tag === "ellipse") {
    const e = el as SVGEllipseElement;
    const rx = e.rx?.baseVal?.value;
    const ry = e.ry?.baseVal?.value;
    if (!Number.isFinite(rx) || !Number.isFinite(ry) || rx < 0 || ry < 0) return null;
    const cx = e.cx?.baseVal?.value ?? 0;
    const cy = e.cy?.baseVal?.value ?? 0;
    const ux = m.a * cx + m.c * cy + m.e;
    const uy = m.b * cx + m.d * cy + m.f;
    const hx = Math.hypot(m.a * rx, m.c * ry);
    const hy = Math.hypot(m.b * rx, m.d * ry);
    return { minX: ux - hx, maxX: ux + hx, minY: uy - hy, maxY: uy + hy };
  }
  if (tag === "rect") {
    const r = el as SVGRectElement;
    const w = r.width?.baseVal?.value;
    const h = r.height?.baseVal?.value;
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < 0 || h < 0) return null;
    const x = r.x?.baseVal?.value ?? 0;
    const y = r.y?.baseVal?.value ?? 0;
    const rawRx = r.rx?.baseVal?.value ?? 0;
    const rawRy = r.ry?.baseVal?.value ?? 0;
    let effRx = rawRx > 0 ? rawRx : !el.hasAttribute("rx") && rawRy > 0 ? rawRy : 0;
    let effRy = rawRy > 0 ? rawRy : !el.hasAttribute("ry") && rawRx > 0 ? rawRx : 0;
    if (effRx <= 0 || effRy <= 0) {
      effRx = 0;
      effRy = 0;
    } else {
      effRx = Math.min(effRx, w / 2);
      effRy = Math.min(effRy, h / 2);
    }
    const cx = x + w / 2;
    const cy = y + h / 2;
    const ix = w / 2 - effRx;
    const iy = h / 2 - effRy;
    const ux = m.a * cx + m.c * cy + m.e;
    const uy = m.b * cx + m.d * cy + m.f;
    const hx = Math.abs(m.a) * ix + Math.abs(m.c) * iy + Math.hypot(m.a * effRx, m.c * effRy);
    const hy = Math.abs(m.b) * ix + Math.abs(m.d) * iy + Math.hypot(m.b * effRx, m.d * effRy);
    return { minX: ux - hx, maxX: ux + hx, minY: uy - hy, maxY: uy + hy };
  }
  if (tag === "line") {
    const l = el as SVGLineElement;
    const x1 = l.x1?.baseVal?.value;
    const y1 = l.y1?.baseVal?.value;
    const x2 = l.x2?.baseVal?.value;
    const y2 = l.y2?.baseVal?.value;
    if (![x1, y1, x2, y2].every(Number.isFinite)) return null;
    return projectPoints([[x1, y1], [x2, y2]], m);
  }
  if (tag === "polygon" || tag === "polyline") {
    const p = el as SVGPolygonElement;
    const list = p.points;
    if (!list || list.length === 0) return null;
    const pts: Array<[number, number]> = [];
    for (let i = 0; i < list.length; i++) {
      const pt = list.getItem(i);
      pts.push([pt.x, pt.y]);
    }
    return projectPoints(pts, m);
  }
  if (tag === "path" && (Math.abs(m.b) > 1e-6 || Math.abs(m.c) > 1e-6)) {
    const pathEl = el as SVGPathElement;
    if (typeof pathEl.getTotalLength === "function" && typeof pathEl.getPointAtLength === "function") {
      try {
        const len = pathEl.getTotalLength();
        if (Number.isFinite(len) && len > 0) {
          const steps = Math.min(512, Math.max(64, Math.ceil(len / 2)));
          const pts: Array<[number, number]> = [];
          for (let i = 0; i <= steps; i++) {
            const pt = pathEl.getPointAtLength((i / steps) * len);
            pts.push([pt.x, pt.y]);
          }
          return projectPoints(pts, m);
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function elementBoundsInTarget(el: Element, elRect: ClipRectBox, toTarget: Mat2D | null, fallbackMat: Mat2D): Bounds2D {
  const screenFallback = () =>
    projectPoints(
      [
        [elRect.left, elRect.top],
        [elRect.right, elRect.top],
        [elRect.left, elRect.bottom],
        [elRect.right, elRect.bottom],
      ],
      fallbackMat,
    );
  if (toTarget) {
    const exact = transformedShapeBounds(el, toTarget);
    if (exact) return exact;
    const gfx = el as SVGGraphicsElement;
    if (el.localName.toLowerCase() !== "foreignobject" && typeof gfx.getBBox === "function") {
      try {
        const bb = gfx.getBBox();
        return projectPoints(
          [
            [bb.x, bb.y],
            [bb.x + bb.width, bb.y],
            [bb.x, bb.y + bb.height],
            [bb.x + bb.width, bb.y + bb.height],
          ],
          toTarget,
        );
      } catch {
        return screenFallback();
      }
    }
  }
  return screenFallback();
}

/**
 * Compute overflow (in screen pixels) of `el` past the root `svgRect` and every
 * clipping nested `<svg>` ancestor in each nested viewport's own local frame,
 * preserving CSS transforms, transform-origin, rotations, and viewBox mapping.
 */
export function computeViewportOverflow(
  el: Element,
  svg: SVGSVGElement,
  svgRect: ClipRectBox,
  elRect: ClipRectBox,
): { dL: number; dT: number; dR: number; dB: number } {
  let rootMinX = elRect.left;
  let rootMaxX = elRect.right;
  let rootMinY = elRect.top;
  let rootMaxY = elRect.bottom;
  const gfx = el as SVGGraphicsElement;
  let elCtm: Mat2D | null = null;
  if (el.localName.toLowerCase() !== "foreignobject" && typeof gfx.getScreenCTM === "function") {
    try {
      const raw = gfx.getScreenCTM();
      if (raw) {
        elCtm = { a: raw.a, b: raw.b, c: raw.c, d: raw.d, e: raw.e, f: raw.f };
        if (Math.abs(elCtm.b) > 1e-6 || Math.abs(elCtm.c) > 1e-6) {
          const exactRoot = transformedShapeBounds(el, elCtm);
          if (exactRoot) {
            rootMinX = exactRoot.minX;
            rootMaxX = exactRoot.maxX;
            rootMinY = exactRoot.minY;
            rootMaxY = exactRoot.maxY;
          }
        }
      }
    } catch {
      elCtm = null;
    }
  }
  let dL = svgRect.left - rootMinX;
  let dT = svgRect.top - rootMinY;
  let dR = rootMaxX - svgRect.right;
  let dB = rootMaxY - svgRect.bottom;

  let cur: Element | null = el.parentElement;
  while (cur && cur !== svg) {
    if (cur.localName.toLowerCase() === "svg") {
      const cs = computedStyleOf(cur);
      const clipsX = isClippingOverflow(cs.overflowX);
      const clipsY = isClippingOverflow(cs.overflowY);
      if (clipsX || clipsY) {
        const ns = cur as SVGSVGElement;
        if (ns.width?.baseVal && ns.height?.baseVal) {
          const vw = ns.width.baseVal.value;
          const vh = ns.height.baseVal.value;
          if ((clipsX && vw <= 0) || (clipsY && vh <= 0)) {
            if (clipsX && vw <= 0) dR = Math.max(dR, elRect.width);
            if (clipsY && vh <= 0) dB = Math.max(dB, elRect.height);
          } else {
            const vpMat = nestedSvgViewportMatrix(ns, vw, vh);
            const invVp = vpMat ? invMat2d(vpMat) : null;
            if (vpMat && invVp) {
              const toVp = elCtm ? mulMat2d(invVp, elCtm) : null;
              const bounds = elementBoundsInTarget(el, elRect, toVp, invVp);
              const scaleX = Math.hypot(vpMat.a, vpMat.b);
              const scaleY = Math.hypot(vpMat.c, vpMat.d);
              if (clipsX) {
                dL = Math.max(dL, (0 - bounds.minX) * scaleX);
                dR = Math.max(dR, (bounds.maxX - vw) * scaleX);
              }
              if (clipsY) {
                dT = Math.max(dT, (0 - bounds.minY) * scaleY);
                dB = Math.max(dB, (bounds.maxY - vh) * scaleY);
              }
            }
          }
        }
      }
    }
    cur = cur.parentElement;
  }
  return { dL, dT, dR, dB };
}
