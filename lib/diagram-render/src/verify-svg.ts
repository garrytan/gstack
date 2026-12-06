/**
 * Offline SVG geometry verifier and staged overflow-release clipping oracle.
 *
 * Runs inside the trusted offline diagram-render page (zero Python, zero sharp,
 * zero external deps). Checks pre-allocation pixel caps (>16 MP -> skipped:
 * too_large), out-of-viewBox elements, zero-area nodes, text-vs-container
 * overflow, sibling/cluster-label collisions with semantic containment
 * exemptions, and selective staged overflow-release Canvas 2D clipping diff.
 */
import { runStagedClipRelease, type ClipRectBox } from "./verify-clip";
import {
  MAX_REPORTED_DEFECTS,
  capDefectFields,
  capElementLabel,
  sanitizeSvgDom,
} from "./verify-sanitize";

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

export const DEFAULT_MAX_PIXELS = 16_000_000;
const DEFAULT_RELEASE_PAD_PX = 48;
const DEFAULT_TOLERANCE_PX = 2.0;
const MAX_STAGE_SIDE_PX = 2400;

let stageSeq = 0;

interface ClosedBoxEntry {
  el: Element;
  box: ClipRectBox;
  hasText: boolean;
}

const round1 = (n: number): number => Math.round(n * 10) / 10;

function toRectBox(r: DOMRect): ClipRectBox {
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
}

function toVerifyBox(b: ClipRectBox, origin: ClipRectBox): VerifyBox {
  return { x: round1(b.left - origin.left), y: round1(b.top - origin.top), width: round1(b.width), height: round1(b.height) };
}

function boxUnion(boxes: ClipRectBox[]): ClipRectBox | null {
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

function isContainedIn(inner: ClipRectBox, outer: ClipRectBox, margin = 4): boolean {
  return (
    inner.left >= outer.left - margin &&
    inner.right <= outer.right + margin &&
    inner.top >= outer.top - margin &&
    inner.bottom <= outer.bottom + margin
  );
}

function isStrictlyContainedContainer(inner: ClipRectBox, outer: ClipRectBox, margin = 4): boolean {
  if (!isContainedIn(inner, outer, margin)) return false;
  return Math.max(1, outer.width * outer.height) > Math.max(1, inner.width * inner.height) * 1.35;
}

function intersectionDims(a: ClipRectBox, b: ClipRectBox): { w: number; h: number } {
  return {
    w: Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)),
    h: Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)),
  };
}

function parseSvgLength(raw: string | null): number | null {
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

function parseSvgDimensions(svg: Element): {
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

function elementTagLabel(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const id = el.getAttribute("id");
  const cls = (el.getAttribute("class") || "").trim().split(/\s+/).filter(Boolean).slice(0, 2).join(".");
  const raw = id ? `${tag}#${id}` : cls ? `${tag}.${cls}` : tag;
  return capElementLabel(raw);
}

function isHiddenElement(el: Element): boolean {
  if (el.closest("defs, clipPath, mask, marker, symbol, pattern, metadata, title, desc, style")) return true;
  let cur: Element | null = el;
  while (cur) {
    if (cur.getAttribute("display") === "none") return true;
    const cs = getComputedStyle(cur);
    if (cs.display === "none" || parseFloat(cs.opacity) === 0) return true;
    if (cur === el && cs.visibility === "hidden") return true;
    if (cur.localName.toLowerCase() === "svg") break;
    cur = cur.parentElement;
  }
  return false;
}

function isTransparentPaint(paint: string): boolean {
  return !paint || paint === "none" || paint === "transparent" || paint === "rgba(0, 0, 0, 0)";
}

function hasVisiblePaint(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === "text" || tag === "tspan" || tag === "foreignobject" || tag === "image") return true;
  const cs = getComputedStyle(el);
  return !isTransparentPaint(cs.fill) || (!isTransparentPaint(cs.stroke) && parseFloat(cs.strokeWidth) > 0);
}

function isTextOrArrowElement(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === "text" || tag === "tspan" || tag === "foreignobject" || tag === "marker") return true;
  if (el.closest("g.label, g.nodeLabel, g.edgeLabel, g.cluster-label")) return true;
  const cs = getComputedStyle(el);
  return (
    el.hasAttribute("marker-end") ||
    el.hasAttribute("marker-start") ||
    el.hasAttribute("marker-mid") ||
    (!!cs.markerEnd && cs.markerEnd !== "none") ||
    (!!cs.markerStart && cs.markerStart !== "none")
  );
}

function hasDecorativeClipOrMask(el: Element, svg: SVGSVGElement): boolean {
  if (isTextOrArrowElement(el)) return false;
  let cur: Element | null = el;
  while (cur && cur !== svg) {
    const cs = getComputedStyle(cur);
    const clipVal = cur.getAttribute("clip-path") || cs.clipPath;
    const maskVal = cur.getAttribute("mask") || cs.mask;
    if ((clipVal && clipVal !== "none") || (maskVal && maskVal !== "none")) return true;
    cur = cur.parentElement;
  }
  return false;
}

function isDecorativeShadow(el: Element): boolean {
  const cs = getComputedStyle(el);
  return parseFloat(cs.opacity) < 0.35 || (!!cs.filter && cs.filter !== "none") || el.getAttribute("data-decorative") === "true";
}

function isScaffoldingEmptyRect(el: Element): boolean {
  if (el.tagName.toLowerCase() !== "rect") return false;
  const cls = el.getAttribute("class") || "";
  if (cls.includes("background") || cls.includes("labelBkg")) return true;
  if (el.closest("g.edgeLabel, g.label, g.cluster-label")) {
    return el.getAttribute("width") !== "0" && el.getAttribute("height") !== "0";
  }
  return false;
}

function collectOutOfViewBoxDefects(
  svg: SVGSVGElement,
  svgRect: ClipRectBox,
  tolerancePx: number,
): { defects: VerifyDefect[]; elementsChecked: number } {
  const defects: VerifyDefect[] = [];
  let elementsChecked = 0;
  for (const el of Array.from(svg.querySelectorAll("text, rect, circle, ellipse, polygon, polyline, path, line, foreignObject"))) {
    if (isHiddenElement(el) || !hasVisiblePaint(el)) continue;
    elementsChecked++;
    if (hasDecorativeClipOrMask(el, svg)) continue;
    const tag = el.tagName.toLowerCase();
    const r = toRectBox(el.getBoundingClientRect());
    if ((r.width <= 0.5 && r.height <= 0.5) || (tag === "text" && !(el.textContent || "").trim())) continue;
    const dL = svgRect.left - r.left;
    const dT = svgRect.top - r.top;
    const dR = r.right - svgRect.right;
    const dB = r.bottom - svgRect.bottom;
    const maxOver = Math.max(dL, dT, dR, dB);
    if (maxOver <= tolerancePx) continue;
    const sides = [
      dL > tolerancePx ? `left +${round1(dL)}px` : "",
      dT > tolerancePx ? `top +${round1(dT)}px` : "",
      dR > tolerancePx ? `right +${round1(dR)}px` : "",
      dB > tolerancePx ? `bottom +${round1(dB)}px` : "",
    ].filter(Boolean);
    const text = tag === "text" || tag === "foreignobject" ? (el.textContent || "").trim().slice(0, 60) : undefined;
    defects.push({
      code: "out-of-viewbox",
      severity: tag === "text" ? "high" : "medium",
      message: `${elementTagLabel(el)} extends outside viewBox (${sides.join(", ")})`,
      element: elementTagLabel(el),
      ...(text ? { text } : {}),
      overflowPx: round1(maxOver),
      box: toVerifyBox(r, svgRect),
    });
  }
  return { defects, elementsChecked };
}

function collectZeroAreaDefects(svg: SVGSVGElement, svgRect: ClipRectBox): VerifyDefect[] {
  const defects: VerifyDefect[] = [];
  const reported = new Set<Element>();
  for (const g of Array.from(svg.querySelectorAll("g.node, g.statediagram-state, g.classGroup, g.er, g.actor"))) {
    if (isHiddenElement(g)) continue;
    const r = toRectBox(g.getBoundingClientRect());
    if (r.width > 0.5 && r.height > 0.5) continue;
    reported.add(g);
    defects.push({
      code: "zero-area-node",
      severity: "high",
      message: `Semantic node ${elementTagLabel(g)} collapsed to zero area (${round1(r.width)}x${round1(r.height)}px)`,
      element: elementTagLabel(g),
      text: (g.textContent || "").trim().slice(0, 60) || undefined,
      box: toVerifyBox(r, svgRect),
    });
  }
  for (const t of Array.from(svg.querySelectorAll("text"))) {
    if (isHiddenElement(t)) continue;
    const txt = (t.textContent || "").trim();
    if (!txt) continue;
    const r = toRectBox(t.getBoundingClientRect());
    if (r.width <= 0.5 || r.height <= 0.5) {
      defects.push({
        code: "zero-area-node",
        severity: "high",
        message: `Visible text "${txt.slice(0, 40)}" rendered with zero area`,
        element: elementTagLabel(t),
        text: txt.slice(0, 60),
        box: toVerifyBox(r, svgRect),
      });
    }
  }
  for (const el of Array.from(svg.querySelectorAll("rect, circle, ellipse, polygon"))) {
    if (isHiddenElement(el) || !hasVisiblePaint(el) || isScaffoldingEmptyRect(el)) continue;
    const parentNode = el.closest("g.node, g.statediagram-state, g.classGroup, g.er, g.actor");
    if (parentNode && reported.has(parentNode)) continue;
    const r = toRectBox(el.getBoundingClientRect());
    if (r.width <= 0.5 || r.height <= 0.5) {
      defects.push({
        code: "zero-area-node",
        severity: "high",
        message: `Shape ${elementTagLabel(el)} has zero area (${round1(r.width)}x${round1(r.height)}px)`,
        element: elementTagLabel(el),
        box: toVerifyBox(r, svgRect),
      });
    }
  }
  return defects;
}

function collectClosedBoxes(svg: SVGSVGElement, svgRect: ClipRectBox, isExcalidraw: boolean): ClosedBoxEntry[] {
  const boxes: ClosedBoxEntry[] = [];
  const isFullCanvas = (b: ClipRectBox) => b.width >= svgRect.width * 0.92 && b.height >= svgRect.height * 0.92;
  for (const el of Array.from(svg.querySelectorAll("rect, polygon, circle, ellipse"))) {
    if (isHiddenElement(el) || !hasVisiblePaint(el) || hasDecorativeClipOrMask(el, svg) || isDecorativeShadow(el)) continue;
    const b = toRectBox(el.getBoundingClientRect());
    if (b.width >= 22 && b.height >= 14 && !isFullCanvas(b)) boxes.push({ el, box: b, hasText: false });
  }
  if (isExcalidraw) {
    for (const g of Array.from(svg.querySelectorAll(":scope > g[stroke-linecap][transform]"))) {
      if (isHiddenElement(g) || hasDecorativeClipOrMask(g, svg) || isDecorativeShadow(g)) continue;
      const kids = Array.from(g.children);
      if (!kids.some((c) => c.tagName.toLowerCase() === "path") || kids.some((c) => c.tagName.toLowerCase() === "g")) continue;
      const b = toRectBox(g.getBoundingClientRect());
      if (b.width >= 22 && b.height >= 14 && !isFullCanvas(b)) boxes.push({ el: g, box: b, hasText: false });
    }
  }
  return boxes;
}

function checkMermaidNodeAndClusterText(
  svg: SVGSVGElement,
  svgRect: ClipRectBox,
  tol: number,
): { defects: VerifyDefect[]; nodesChecked: number } {
  const defects: VerifyDefect[] = [];
  let nodesChecked = 0;
  for (const g of Array.from(svg.querySelectorAll("g.node, g.statediagram-state:not(.statediagram-cluster), g.classGroup, g.er"))) {
    if (isHiddenElement(g)) continue;
    nodesChecked++;
    const shapes = Array.from(
      g.querySelectorAll(":scope > rect, :scope > polygon, :scope > circle, :scope > ellipse, :scope > path, :scope > g.basic > rect, :scope > g.basic > polygon, :scope > g.basic > path"),
    )
      .filter((s) => !isHiddenElement(s) && hasVisiblePaint(s))
      .map((s) => toRectBox(s.getBoundingClientRect()))
      .filter((b) => b.width > 4 && b.height > 4);
    const shapeBox = boxUnion(shapes);
    if (!shapeBox) continue;
    for (const t of Array.from(g.querySelectorAll("text, foreignObject"))) {
      if (isHiddenElement(t) || t.closest("g.node, g.statediagram-state, g.classGroup, g.er") !== g) continue;
      const txt = (t.textContent || "").trim();
      if (!txt) continue;
      const tr = toRectBox(t.getBoundingClientRect());
      if (tr.width <= 0.5 || tr.height <= 0.5) continue;
      const maxOver = Math.max(shapeBox.left - tr.left, shapeBox.top - tr.top, tr.right - shapeBox.right, tr.bottom - shapeBox.bottom);
      if (maxOver > tol) {
        defects.push({
          code: "text-overflow",
          severity: "high",
          message: `Node text "${txt.slice(0, 45)}" overflows ${elementTagLabel(g)} by ${round1(maxOver)}px`,
          element: elementTagLabel(g),
          text: txt.slice(0, 60),
          overflowPx: round1(maxOver),
          box: toVerifyBox(tr, svgRect),
        });
      }
    }
  }
  for (const rect of Array.from(svg.querySelectorAll("rect.actor, rect.note"))) {
    if (isHiddenElement(rect) || !rect.parentElement) continue;
    const sb = toRectBox(rect.getBoundingClientRect());
    if (sb.width < 4 || sb.height < 4) continue;
    for (const t of Array.from(rect.parentElement.querySelectorAll(":scope > text"))) {
      if (isHiddenElement(t) || !(t.textContent || "").trim()) continue;
      const tb = toRectBox(t.getBoundingClientRect());
      const maxOver = Math.max(sb.left - tb.left, sb.top - tb.top, tb.right - sb.right, tb.bottom - sb.bottom);
      if (maxOver > tol) {
        const txt = (t.textContent || "").trim();
        defects.push({
          code: "text-overflow",
          severity: "high",
          message: `Sequence label "${txt.slice(0, 45)}" overflows ${elementTagLabel(rect)} by ${round1(maxOver)}px`,
          element: elementTagLabel(rect),
          text: txt.slice(0, 60),
          overflowPx: round1(maxOver),
          box: toVerifyBox(tb, svgRect),
        });
      }
    }
  }
  for (const cluster of Array.from(svg.querySelectorAll("g.cluster, g.statediagram-cluster"))) {
    if (isHiddenElement(cluster)) continue;
    const rect = cluster.querySelector(":scope > rect.outer, :scope > g > rect.outer, :scope > rect");
    const label = cluster.querySelector(":scope > g.cluster-label");
    if (!rect || !label || isHiddenElement(label)) continue;
    const rb = toRectBox(rect.getBoundingClientRect());
    const lb = toRectBox(label.getBoundingClientRect());
    if (lb.width <= 1 || lb.height <= 1) continue;
    const maxOver = Math.max(rb.left - lb.left, lb.right - rb.right, rb.top - lb.top);
    if (maxOver > tol) {
      const txt = (label.textContent || "").trim();
      defects.push({
        code: "text-overflow",
        severity: "high",
        message: `Cluster title "${txt.slice(0, 45)}" overflows ${elementTagLabel(cluster)} by ${round1(maxOver)}px`,
        element: elementTagLabel(cluster),
        text: txt.slice(0, 60),
        overflowPx: round1(maxOver),
        box: toVerifyBox(lb, svgRect),
      });
    }
  }
  return { defects, nodesChecked };
}

function checkGeneralBoxAndForeignObjectText(
  svg: SVGSVGElement,
  svgRect: ClipRectBox,
  tol: number,
  hasMermaidNodes: boolean,
  closedBoxes: ClosedBoxEntry[],
): { defects: VerifyDefect[]; textsChecked: number } {
  const defects: VerifyDefect[] = [];
  const allTexts = Array.from(svg.querySelectorAll("text")).filter((t) => !isHiddenElement(t) && (t.textContent || "").trim().length > 0);
  if (!hasMermaidNodes && closedBoxes.length > 0) {
    const flagged = new Set<Element>();
    for (const t of allTexts) {
      const tb = toRectBox(t.getBoundingClientRect());
      if (tb.width <= 1 || tb.height <= 1) continue;
      const tcx = (tb.left + tb.right) / 2;
      const tcy = (tb.top + tb.bottom) / 2;
      const cands = closedBoxes.filter((bx) => {
        if (tcy < bx.box.top || tcy > bx.box.bottom) return false;
        return (tcx >= bx.box.left && tcx <= bx.box.right) || (tb.left >= bx.box.left - 4 && tb.left <= bx.box.right - 8);
      });
      if (cands.length === 0) continue;
      cands.sort((a, b) => a.box.width * a.box.height - b.box.width * b.box.height);
      const enc = cands[0];
      enc.hasText = true;
      const maxOver = Math.max(enc.box.left - tb.left, tb.right - enc.box.right, enc.box.top - tb.top, tb.bottom - enc.box.bottom);
      if (maxOver > Math.max(tol, 3.0) && !flagged.has(enc.el)) {
        flagged.add(enc.el);
        const txt = (t.textContent || "").trim();
        defects.push({
          code: "text-overflow",
          severity: "high",
          message: `Text "${txt.slice(0, 45)}" overflows enclosing shape ${elementTagLabel(enc.el)} by ${round1(maxOver)}px`,
          element: elementTagLabel(enc.el),
          text: txt.slice(0, 60),
          overflowPx: round1(maxOver),
          box: toVerifyBox(tb, svgRect),
        });
      }
    }
  }
  for (const fo of Array.from(svg.querySelectorAll("foreignObject"))) {
    if (isHiddenElement(fo) || !(fo.textContent || "").trim()) continue;
    for (const child of Array.from(fo.querySelectorAll("*"))) {
      const h = child as HTMLElement;
      const cs = getComputedStyle(h);
      const clips = cs.overflow !== "visible" || cs.overflowX !== "visible" || cs.overflowY !== "visible";
      if (!clips || h.clientWidth <= 0 || h.clientHeight <= 0) continue;
      const maxOver = Math.max(h.scrollWidth - h.clientWidth, h.scrollHeight - h.clientHeight);
      if (maxOver > tol) {
        const txt = (fo.textContent || "").trim();
        defects.push({
          code: "text-overflow",
          severity: "high",
          message: `foreignObject text "${txt.slice(0, 45)}" clipped inside container by ${round1(maxOver)}px`,
          element: elementTagLabel(fo),
          text: txt.slice(0, 60),
          overflowPx: round1(maxOver),
          box: toVerifyBox(toRectBox(fo.getBoundingClientRect()), svgRect),
        });
        break;
      }
    }
  }
  return { defects, textsChecked: allTexts.length };
}

function collectNodeAndClusterCollisions(
  svg: SVGSVGElement,
  svgRect: ClipRectBox,
  closedBoxes: ClosedBoxEntry[],
): { defects: VerifyDefect[]; clustersChecked: number } {
  const defects: VerifyDefect[] = [];
  const leafNodes = Array.from(svg.querySelectorAll("g.node, g.classGroup, g.er, g.statediagram-state:not(.statediagram-cluster)"))
    .filter((g) => !isHiddenElement(g) && !g.querySelector("g.node, g.statediagram-state, g.cluster"))
    .map((g) => ({ el: g, label: elementTagLabel(g), box: toRectBox(g.getBoundingClientRect()) }))
    .filter((n) => n.box.width > 2 && n.box.height > 2);

  for (let i = 0; i < leafNodes.length; i++) {
    for (let j = i + 1; j < leafNodes.length; j++) {
      const a = leafNodes[i];
      const b = leafNodes[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const { w, h } = intersectionDims(a.box, b.box);
      if (w > 3 && h > 3) {
        defects.push({
          code: "sibling-collision",
          severity: "high",
          message: `Sibling nodes ${a.label} and ${b.label} overlap (${round1(w)}x${round1(h)}px)`,
          element: `${a.label} <> ${b.label}`,
          box: toVerifyBox(a.box, svgRect),
        });
      }
    }
  }

  for (const el of Array.from(svg.querySelectorAll("g.edgeLabel"))) {
    if (isHiddenElement(el) || !(el.textContent || "").trim()) continue;
    const eb = toRectBox(el.getBoundingClientRect());
    if (eb.width <= 2 || eb.height <= 2) continue;
    for (const n of leafNodes) {
      const { w, h } = intersectionDims(eb, n.box);
      if (w > 4 && h > 4) {
        const txt = (el.textContent || "").trim().slice(0, 35);
        defects.push({
          code: "sibling-collision",
          severity: "high",
          message: `Edge label "${txt}" collides with node ${n.label} (${round1(w)}x${round1(h)}px)`,
          element: n.label,
          text: txt,
          box: toVerifyBox(eb, svgRect),
        });
      }
    }
  }

  const clusters = Array.from(svg.querySelectorAll("g.cluster, g.statediagram-cluster"))
    .filter((g) => !isHiddenElement(g))
    .map((g) => {
      const rect = g.querySelector(":scope > rect.outer, :scope > g > rect.outer, :scope > rect");
      const label = g.querySelector(":scope > g.cluster-label");
      return {
        el: g,
        id: elementTagLabel(g),
        rectBox: toRectBox((rect || g).getBoundingClientRect()),
        labelBox: label && !isHiddenElement(label) ? toRectBox(label.getBoundingClientRect()) : null,
        labelText: (label?.textContent || "").trim().slice(0, 50),
      };
    });
  for (let i = 0; i < clusters.length; i++) {
    for (let j = 0; j < clusters.length; j++) {
      if (i === j) continue;
      const a = clusters[i];
      const b = clusters[j];
      if (!a.labelBox || a.labelBox.width <= 1) continue;
      if (a.el.contains(b.el) || b.el.contains(a.el) || isContainedIn(a.rectBox, b.rectBox, 6) || isContainedIn(b.rectBox, a.rectBox, 6)) {
        continue;
      }
      const { w, h } = intersectionDims(a.labelBox, b.rectBox);
      if (w > 3 && h > 3) {
        defects.push({
          code: "cluster-label-collision",
          severity: "high",
          message: `Cluster label "${a.labelText}" collides with sibling cluster "${b.labelText || b.id}" (${round1(w)}x${round1(h)}px)`,
          element: a.id,
          text: a.labelText,
          box: toVerifyBox(a.labelBox, svgRect),
        });
      }
    }
  }

  if (leafNodes.length === 0) {
    const candidateNodes = closedBoxes.filter(
      (b) =>
        b.hasText ||
        b.el.hasAttribute("data-node") ||
        (b.el.getAttribute("class") || "").includes("node") ||
        (b.el.tagName.toLowerCase() === "g" && b.el.hasAttribute("stroke-linecap")),
    );
    for (let i = 0; i < candidateNodes.length; i++) {
      for (let j = i + 1; j < candidateNodes.length; j++) {
        const a = candidateNodes[i];
        const b = candidateNodes[j];
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
        if (isStrictlyContainedContainer(a.box, b.box) || isStrictlyContainedContainer(b.box, a.box)) continue;
        const { w, h } = intersectionDims(a.box, b.box);
        if (w > 4 && h > 4) {
          defects.push({
            code: "sibling-collision",
            severity: "high",
            message: `Sibling boxes ${elementTagLabel(a.el)} and ${elementTagLabel(b.el)} overlap (${round1(w)}x${round1(h)}px)`,
            element: `${elementTagLabel(a.el)} <> ${elementTagLabel(b.el)}`,
            box: toVerifyBox(a.box, svgRect),
          });
        }
      }
    }
  }

  return { defects, clustersChecked: clusters.length };
}

function collectTextTextCollisions(svg: SVGSVGElement, svgRect: ClipRectBox): VerifyDefect[] {
  const defects: VerifyDefect[] = [];
  const texts = Array.from(svg.querySelectorAll("text"))
    .filter((t) => !isHiddenElement(t) && (t.textContent || "").trim().length > 0)
    .map((t) => ({ el: t, txt: (t.textContent || "").trim().slice(0, 40), box: toRectBox(t.getBoundingClientRect()) }))
    .filter((x) => x.box.width > 2 && x.box.height > 2);
  for (let i = 0; i < texts.length; i++) {
    for (let j = i + 1; j < texts.length; j++) {
      const a = texts[i];
      const b = texts[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const { w, h } = intersectionDims(a.box, b.box);
      if (w <= 4 || h <= 4) continue;
      if (a.el.parentElement === b.el.parentElement && h < Math.min(a.box.height, b.box.height) * 0.45) continue;
      defects.push({
        code: "sibling-collision",
        severity: "high",
        message: `Text "${a.txt}" collides with "${b.txt}" (${round1(w)}x${round1(h)}px)`,
        element: elementTagLabel(a.el),
        text: `${a.txt} <> ${b.txt}`,
        box: toVerifyBox(a.box, svgRect),
      });
    }
  }
  return defects;
}

function makeEarlyReport(
  status: "skipped" | "error",
  reason: "too_large" | "invalid_svg",
  vb: { x: number; y: number; width: number; height: number },
  rasterPixels: number,
  maxPixels: number,
  started: number,
): VerifyDiagramReport {
  return {
    status,
    reason,
    viewBox: vb,
    rasterPixels,
    maxPixels,
    durationMs: round1(performance.now() - started),
    defects: [],
    metrics: { elementsChecked: 0, nodesChecked: 0, textsChecked: 0, clustersChecked: 0, clipReleasePixels: 0, clipReleaseRan: false },
  };
}

export async function verifyDiagramSvg(
  svgText: string,
  options: VerifyDiagramOptions = {},
): Promise<VerifyDiagramReport> {
  const started = performance.now();
  const maxPixels = options.maxPixels ?? DEFAULT_MAX_PIXELS;
  const releasePadPx = options.releasePadPx ?? DEFAULT_RELEASE_PAD_PX;
  const tolerancePx = options.tolerancePx ?? DEFAULT_TOLERANCE_PX;
  const zeroVb = { x: 0, y: 0, width: 0, height: 0 };

  if (typeof svgText !== "string" || !svgText.trim()) {
    return makeEarlyReport("error", "invalid_svg", zeroVb, 0, maxPixels, started);
  }
  const parsed = new DOMParser().parseFromString(svgText, "image/svg+xml");
  const root = parsed.documentElement;
  if (parsed.querySelector("parsererror") || !root || root.tagName.toLowerCase() !== "svg") {
    return makeEarlyReport("error", "invalid_svg", zeroVb, 0, maxPixels, started);
  }
  const { viewBox: vb, explicitWidth, explicitHeight } = parseSvgDimensions(root);
  if (vb.width <= 0 || vb.height <= 0) {
    return makeEarlyReport("error", "invalid_svg", vb, 0, maxPixels, started);
  }

  const intrinsicPixels = Math.round(vb.width * vb.height);
  const explicitPixels = explicitWidth && explicitHeight ? Math.round(explicitWidth * explicitHeight) : 0;
  const targetPixels =
    options.targetWidthPx && options.targetWidthPx > 0
      ? Math.round(options.targetWidthPx * Math.round(vb.height * (options.targetWidthPx / vb.width)))
      : 0;
  const rasterPixels = Math.max(intrinsicPixels, explicitPixels, targetPixels);
  if (rasterPixels > maxPixels) {
    return makeEarlyReport("skipped", "too_large", vb, rasterPixels, maxPixels, started);
  }

  sanitizeSvgDom(root);

  const stage = document.createElement("div");
  stage.id = `gstack-verify-stage-${++stageSeq}`;
  stage.style.cssText = "position:fixed;left:-100000px;top:0;background:#fff;padding:0;margin:0;pointer-events:none;overflow:visible;";
  const adopted = document.importNode(root, true) as unknown as SVGSVGElement;
  const desiredW = options.targetWidthPx && options.targetWidthPx > 0 ? options.targetWidthPx : vb.width;
  const stageW = Math.min(Math.max(Math.round(desiredW), 100), MAX_STAGE_SIDE_PX);
  const stageH = Math.max(Math.round(vb.height * (stageW / vb.width)), 40);
  adopted.setAttribute("width", String(stageW));
  adopted.setAttribute("height", String(stageH));
  adopted.style.width = `${stageW}px`;
  adopted.style.height = `${stageH}px`;
  adopted.style.maxWidth = "none";
  stage.appendChild(adopted);
  document.body.appendChild(stage);

  try {
    // Wait for layout + any SVG-embedded @font-face (e.g. Excalifont) AFTER mounting.
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const svgRect = toRectBox(adopted.getBoundingClientRect());
    const isExcalidraw =
      svgText.includes("svg-source:excalidraw") ||
      adopted.classList.contains("excalidraw-svg") ||
      adopted.querySelector(":scope > g[stroke-linecap][transform]") !== null;

    const closedBoxes = collectClosedBoxes(adopted, svgRect, isExcalidraw);
    const oob = collectOutOfViewBoxDefects(adopted, svgRect, tolerancePx);
    const zeroArea = collectZeroAreaDefects(adopted, svgRect);
    const tol = Math.max(tolerancePx, 2.5);
    const mermaidText = checkMermaidNodeAndClusterText(adopted, svgRect, tol);
    const generalText = checkGeneralBoxAndForeignObjectText(adopted, svgRect, tol, mermaidText.nodesChecked > 0, closedBoxes);
    const colls = collectNodeAndClusterCollisions(adopted, svgRect, closedBoxes);
    const textColls = collectTextTextCollisions(adopted, svgRect);

    let clipRes = { defects: [] as VerifyDefect[], clippedPixels: 0, ran: false };
    try {
      clipRes = await runStagedClipRelease(adopted, vb, svgRect, releasePadPx);
    } catch {
      clipRes = { defects: [], clippedPixels: 0, ran: false };
    }

    const allDefects = [
      ...oob.defects,
      ...zeroArea,
      ...mermaidText.defects,
      ...generalText.defects,
      ...colls.defects,
      ...textColls,
      ...clipRes.defects,
    ]
      .map(capDefectFields)
      .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "high" ? -1 : 1));
    const truncatedDefects = Math.max(0, allDefects.length - MAX_REPORTED_DEFECTS);
    const defects = truncatedDefects > 0 ? allDefects.slice(0, MAX_REPORTED_DEFECTS) : allDefects;
    const status: VerifyStatus =
      allDefects.length > 0 ? "fail" : !clipRes.ran ? "error" : "pass";
    const reason = status === "error" ? ("clip_check_unavailable" as const) : undefined;
    return {
      status,
      ...(reason ? { reason } : {}),
      viewBox: vb,
      rasterPixels,
      maxPixels,
      durationMs: round1(performance.now() - started),
      defects,
      metrics: {
        elementsChecked: oob.elementsChecked,
        nodesChecked: mermaidText.nodesChecked,
        textsChecked: generalText.textsChecked,
        clustersChecked: colls.clustersChecked,
        clipReleasePixels: clipRes.clippedPixels,
        clipReleaseRan: clipRes.ran,
        ...(truncatedDefects > 0 ? { totalDefects: allDefects.length, truncatedDefects } : {}),
      },
    };
  } finally {
    stage.remove();
  }
}
