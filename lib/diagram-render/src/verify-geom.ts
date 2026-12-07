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

/**
 * Compute the screen-space viewport box of a nested `<svg>` element.
 * Chromium's `nestedSvg.getBoundingClientRect()` returns the unclipped union
 * of its children rather than its viewport rectangle, so we map the element's
 * resolved x/y/width/height through its parent CTM (plus any own transform).
 */
export function nestedSvgViewportBox(nestedSvg: Element): ClipRectBox | null {
  const ns = nestedSvg as SVGSVGElement;
  const parent = ns.parentElement as (Element & { getScreenCTM?: () => DOMMatrix | null }) | null;
  if (!parent) return null;
  if (typeof parent.getScreenCTM !== "function") return toRectBox(ns.getBoundingClientRect());
  if (!ns.x?.baseVal || !ns.y?.baseVal || !ns.width?.baseVal || !ns.height?.baseVal) return null;
  let ctm = parent.getScreenCTM();
  if (!ctm) return null;
  const ownMat = (ns as unknown as SVGGraphicsElement).transform?.baseVal?.consolidate?.()?.matrix;
  if (ownMat) ctm = ctm.multiply(ownMat);
  const x = ns.x.baseVal.value;
  const y = ns.y.baseVal.value;
  const w = ns.width.baseVal.value;
  const h = ns.height.baseVal.value;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return null;
  const pts = [
    [x, y], [x + w, y], [x, y + h], [x + w, y + h],
  ].map(([px, py]) => [ctm!.a * px + ctm!.c * py + ctm!.e, ctm!.b * px + ctm!.d * py + ctm!.f]);
  const left = Math.min(...pts.map((p) => p[0]));
  const right = Math.max(...pts.map((p) => p[0]));
  const top = Math.min(...pts.map((p) => p[1]));
  const bottom = Math.max(...pts.map((p) => p[1]));
  return { left, top, right, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

/** Intersect the root `svgRect` with every clipping nested `<svg>` ancestor. */
export function effectiveViewportBounds(el: Element, svg: SVGSVGElement, svgRect: ClipRectBox): ClipRectBox {
  let { left, top, right, bottom } = svgRect;
  let cur: Element | null = el.parentElement;
  while (cur && cur !== svg) {
    if (cur.localName.toLowerCase() === "svg") {
      const cs = computedStyleOf(cur);
      const clipsX = cs.overflowX !== "visible";
      const clipsY = cs.overflowY !== "visible";
      if (clipsX || clipsY) {
        const vp = nestedSvgViewportBox(cur);
        if (vp) {
          if (clipsX) {
            if (vp.left > left) left = vp.left;
            if (vp.right < right) right = vp.right;
          }
          if (clipsY) {
            if (vp.top > top) top = vp.top;
            if (vp.bottom < bottom) bottom = vp.bottom;
          }
        }
      }
    }
    cur = cur.parentElement;
  }
  return { left, top, right, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}
