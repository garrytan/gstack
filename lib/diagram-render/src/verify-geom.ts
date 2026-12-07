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
  let dL = svgRect.left - elRect.left;
  let dT = svgRect.top - elRect.top;
  let dR = elRect.right - svgRect.right;
  let dB = elRect.bottom - svgRect.bottom;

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
              let corners: Array<[number, number]> | null = null;
              const gfx = el as SVGGraphicsElement;
              if (el.localName.toLowerCase() !== "foreignobject" && typeof gfx.getBBox === "function" && typeof gfx.getScreenCTM === "function") {
                try {
                  const bb = gfx.getBBox();
                  const elCtm = gfx.getScreenCTM();
                  if (elCtm) {
                    const toVp = mulMat2d(invVp, { a: elCtm.a, b: elCtm.b, c: elCtm.c, d: elCtm.d, e: elCtm.e, f: elCtm.f });
                    corners = [
                      [bb.x, bb.y],
                      [bb.x + bb.width, bb.y],
                      [bb.x, bb.y + bb.height],
                      [bb.x + bb.width, bb.y + bb.height],
                    ].map(([px, py]) => [toVp.a * px + toVp.c * py + toVp.e, toVp.b * px + toVp.d * py + toVp.f]);
                  }
                } catch {
                  corners = null;
                }
              }
              if (!corners) {
                corners = [
                  [elRect.left, elRect.top],
                  [elRect.right, elRect.top],
                  [elRect.left, elRect.bottom],
                  [elRect.right, elRect.bottom],
                ].map(([px, py]) => [invVp.a * px + invVp.c * py + invVp.e, invVp.b * px + invVp.d * py + invVp.f]);
              }
              const minX = Math.min(...corners.map((p) => p[0]));
              const maxX = Math.max(...corners.map((p) => p[0]));
              const minY = Math.min(...corners.map((p) => p[1]));
              const maxY = Math.max(...corners.map((p) => p[1]));
              const scaleX = Math.hypot(vpMat.a, vpMat.b);
              const scaleY = Math.hypot(vpMat.c, vpMat.d);
              if (clipsX) {
                dL = Math.max(dL, (0 - minX) * scaleX);
                dR = Math.max(dR, (maxX - vw) * scaleX);
              }
              if (clipsY) {
                dT = Math.max(dT, (0 - minY) * scaleY);
                dB = Math.max(dB, (maxY - vh) * scaleY);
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
