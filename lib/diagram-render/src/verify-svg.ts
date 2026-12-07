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
  boxUnion,
  computedStyleOf,
  computeViewportOverflow,
  elementTagLabel,
  hasDecorativeClipOrMask,
  hasVisiblePaint,
  intersectionDims,
  isContainedIn,
  isDecorativeShadow,
  isHiddenElement,
  isScaffoldingEmptyRect,
  isStrictlyContainedContainer,
  parseSvgDimensions,
  round1,
  toRectBox,
  toVerifyBox,
  type ClosedBoxEntry,
  type VerifyBox,
  type VerifyDefect,
  type VerifyDefectCode,
  type VerifyDiagramOptions,
  type VerifyDiagramReport,
  type VerifyStatus,
} from "./verify-geom";
import {
  MAX_REPORTED_DEFECTS,
  capDefectFields,
  mountIsolatedSvgStage,
  sanitizeSvgDom,
} from "./verify-sanitize";

export type {
  VerifyBox,
  VerifyDefect,
  VerifyDefectCode,
  VerifyDiagramOptions,
  VerifyDiagramReport,
  VerifyStatus,
};

export const DEFAULT_MAX_PIXELS = 16_000_000;
const DEFAULT_RELEASE_PAD_PX = 48;
const DEFAULT_TOLERANCE_PX = 2.0;
const MAX_STAGE_SIDE_PX = 2400;
const SVG_NS = "http://www.w3.org/2000/svg";

let stageSeq = 0;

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
    const tag = el.localName.toLowerCase();
    const r = toRectBox(el.getBoundingClientRect());
    if ((r.width <= 0.5 && r.height <= 0.5) || (tag === "text" && !(el.textContent || "").trim())) continue;
    const { dL, dT, dR, dB } = computeViewportOverflow(el, svg, svgRect, r);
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
      if (!kids.some((c) => c.localName.toLowerCase() === "path") || kids.some((c) => c.localName.toLowerCase() === "g")) continue;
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
  const actorGroups = new Map<Element, Array<{ rect: Element; box: ClipRectBox }>>();
  for (const rect of Array.from(svg.querySelectorAll("rect.actor, rect.note"))) {
    if (isHiddenElement(rect) || !rect.parentElement) continue;
    const sb = toRectBox(rect.getBoundingClientRect());
    if (sb.width < 4 || sb.height < 4) continue;
    const list = actorGroups.get(rect.parentElement) ?? [];
    list.push({ rect, box: sb });
    actorGroups.set(rect.parentElement, list);
  }
  for (const [parent, rects] of actorGroups.entries()) {
    for (const t of Array.from(parent.querySelectorAll(":scope > text"))) {
      if (isHiddenElement(t) || !(t.textContent || "").trim()) continue;
      const tb = toRectBox(t.getBoundingClientRect());
      if (tb.width <= 0.5 || tb.height <= 0.5) continue;
      const isActorLabel = t.matches("text.actor");
      const isNoteLabel = t.matches("text.noteText");
      const typedRects = isActorLabel
        ? rects.filter((e) => e.rect.matches("rect.actor"))
        : isNoteLabel
          ? rects.filter((e) => e.rect.matches("rect.note"))
          : rects;
      const candidates = typedRects.length > 0 ? typedRects : rects;
      let owner: { rect: Element; box: ClipRectBox } | null = null;
      let bestArea = 0;
      for (const entry of candidates) {
        const { w, h } = intersectionDims(entry.box, tb);
        const area = w * h;
        if (area > bestArea) {
          bestArea = area;
          owner = entry;
        }
      }
      if (!owner && (isActorLabel || isNoteLabel) && typedRects.length > 0) {
        const tcx = (tb.left + tb.right) / 2;
        const tcy = (tb.top + tb.bottom) / 2;
        let bestDist = Infinity;
        for (const entry of typedRects) {
          const dist = Math.hypot(tcx - (entry.box.left + entry.box.right) / 2, tcy - (entry.box.top + entry.box.bottom) / 2);
          if (dist < bestDist) {
            bestDist = dist;
            owner = entry;
          }
        }
      }
      if (!owner) continue;
      const sb = owner.box;
      const maxOver = Math.max(sb.left - tb.left, sb.top - tb.top, tb.right - sb.right, tb.bottom - sb.bottom);
      if (maxOver > tol) {
        const txt = (t.textContent || "").trim();
        defects.push({
          code: "text-overflow",
          severity: "high",
          message: `Sequence label "${txt.slice(0, 45)}" overflows ${elementTagLabel(owner.rect)} by ${round1(maxOver)}px`,
          element: elementTagLabel(owner.rect),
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
      const cs = computedStyleOf(h);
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
  maxDefects = MAX_REPORTED_DEFECTS,
): { defects: VerifyDefect[]; clustersChecked: number; omitted: number } {
  const defects: VerifyDefect[] = [];
  let omitted = 0;
  const pushDefect = (d: VerifyDefect): boolean => {
    if (defects.length >= maxDefects) {
      omitted++;
      return false;
    }
    defects.push(d);
    return true;
  };
  const leafNodes = Array.from(svg.querySelectorAll("g.node, g.classGroup, g.er, g.statediagram-state:not(.statediagram-cluster)"))
    .filter((g) => !isHiddenElement(g) && !g.querySelector("g.node, g.statediagram-state, g.cluster"))
    .map((g) => ({ el: g, label: elementTagLabel(g), box: toRectBox(g.getBoundingClientRect()) }))
    .filter((n) => n.box.width > 2 && n.box.height > 2);

  leafLoop: for (let i = 0; i < leafNodes.length; i++) {
    for (let j = i + 1; j < leafNodes.length; j++) {
      const a = leafNodes[i];
      const b = leafNodes[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const { w, h } = intersectionDims(a.box, b.box);
      if (w > 3 && h > 3) {
        if (!pushDefect({
          code: "sibling-collision",
          severity: "high",
          message: `Sibling nodes ${a.label} and ${b.label} overlap (${round1(w)}x${round1(h)}px)`,
          element: `${a.label} <> ${b.label}`,
          box: toVerifyBox(a.box, svgRect),
        })) break leafLoop;
      }
    }
  }

  if (omitted === 0) {
    edgeLoop: for (const el of Array.from(svg.querySelectorAll("g.edgeLabel"))) {
      if (isHiddenElement(el) || !(el.textContent || "").trim()) continue;
      const eb = toRectBox(el.getBoundingClientRect());
      if (eb.width <= 2 || eb.height <= 2) continue;
      for (const n of leafNodes) {
        const { w, h } = intersectionDims(eb, n.box);
        if (w > 4 && h > 4) {
          const txt = (el.textContent || "").trim().slice(0, 35);
          if (!pushDefect({
            code: "sibling-collision",
            severity: "high",
            message: `Edge label "${txt}" collides with node ${n.label} (${round1(w)}x${round1(h)}px)`,
            element: n.label,
            text: txt,
            box: toVerifyBox(eb, svgRect),
          })) break edgeLoop;
        }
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
  if (omitted === 0) {
    clusterLoop: for (let i = 0; i < clusters.length; i++) {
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
          if (!pushDefect({
            code: "cluster-label-collision",
            severity: "high",
            message: `Cluster label "${a.labelText}" collides with sibling cluster "${b.labelText || b.id}" (${round1(w)}x${round1(h)}px)`,
            element: a.id,
            text: a.labelText,
            box: toVerifyBox(a.labelBox, svgRect),
          })) break clusterLoop;
        }
      }
    }
  }

  if (omitted === 0 && leafNodes.length === 0) {
    const candidateNodes = closedBoxes.filter(
      (b) =>
        b.hasText ||
        b.el.hasAttribute("data-node") ||
        (b.el.getAttribute("class") || "").includes("node") ||
        (b.el.localName.toLowerCase() === "g" && b.el.hasAttribute("stroke-linecap")),
    );
    boxLoop: for (let i = 0; i < candidateNodes.length; i++) {
      for (let j = i + 1; j < candidateNodes.length; j++) {
        const a = candidateNodes[i];
        const b = candidateNodes[j];
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
        if (isStrictlyContainedContainer(a.box, b.box) || isStrictlyContainedContainer(b.box, a.box)) continue;
        const { w, h } = intersectionDims(a.box, b.box);
        if (w > 4 && h > 4) {
          if (!pushDefect({
            code: "sibling-collision",
            severity: "high",
            message: `Sibling boxes ${elementTagLabel(a.el)} and ${elementTagLabel(b.el)} overlap (${round1(w)}x${round1(h)}px)`,
            element: `${elementTagLabel(a.el)} <> ${elementTagLabel(b.el)}`,
            box: toVerifyBox(a.box, svgRect),
          })) break boxLoop;
        }
      }
    }
  }

  return { defects, clustersChecked: clusters.length, omitted };
}

function collectTextTextCollisions(
  svg: SVGSVGElement,
  svgRect: ClipRectBox,
  maxDefects = MAX_REPORTED_DEFECTS,
): { defects: VerifyDefect[]; omitted: number } {
  const defects: VerifyDefect[] = [];
  let omitted = 0;
  const texts = Array.from(svg.querySelectorAll("text"))
    .filter((t) => !isHiddenElement(t) && (t.textContent || "").trim().length > 0)
    .map((t) => ({ el: t, txt: (t.textContent || "").trim().slice(0, 40), box: toRectBox(t.getBoundingClientRect()) }))
    .filter((x) => x.box.width > 2 && x.box.height > 2);
  textLoop: for (let i = 0; i < texts.length; i++) {
    for (let j = i + 1; j < texts.length; j++) {
      const a = texts[i];
      const b = texts[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const { w, h } = intersectionDims(a.box, b.box);
      if (w <= 4 || h <= 4) continue;
      if (a.el.parentElement === b.el.parentElement && h < Math.min(a.box.height, b.box.height) * 0.45) continue;
      if (defects.length >= maxDefects) {
        omitted++;
        break textLoop;
      }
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
  return { defects, omitted };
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
  const isSvgRoot =
    !!root &&
    root.localName.toLowerCase() === "svg" &&
    root.namespaceURI === SVG_NS;
  if (parsed.querySelector("parsererror") || !isSvgRoot) {
    return makeEarlyReport("error", "invalid_svg", zeroVb, 0, maxPixels, started);
  }
  const { viewBox: vb, explicitWidth, explicitHeight } = parseSvgDimensions(root);
  if (vb.width <= 0 || vb.height <= 0) {
    return makeEarlyReport("error", "invalid_svg", vb, 0, maxPixels, started);
  }

  const vpWidth =
    explicitWidth && explicitWidth > 0
      ? explicitWidth
      : explicitHeight && explicitHeight > 0
        ? explicitHeight * (vb.width / vb.height)
        : vb.width;
  const vpHeight =
    explicitHeight && explicitHeight > 0
      ? explicitHeight
      : explicitWidth && explicitWidth > 0
        ? explicitWidth * (vb.height / vb.width)
        : vb.height;

  const intrinsicPixels = Math.round(vb.width * vb.height);
  const explicitPixels = explicitWidth && explicitHeight ? Math.round(explicitWidth * explicitHeight) : 0;
  const viewportPixels = Math.round(vpWidth * vpHeight);
  const targetPixels =
    options.targetWidthPx && options.targetWidthPx > 0
      ? Math.round(options.targetWidthPx * Math.round(options.targetWidthPx * (vpHeight / vpWidth)))
      : 0;
  const rawRasterPixels = Math.max(intrinsicPixels, explicitPixels, viewportPixels, targetPixels);
  const rasterPixels = Number.isFinite(rawRasterPixels) ? rawRasterPixels : Number.MAX_SAFE_INTEGER;
  if (rasterPixels > maxPixels) {
    return makeEarlyReport("skipped", "too_large", vb, rasterPixels, maxPixels, started);
  }

  sanitizeSvgDom(root);
  root.setAttribute("viewBox", `${vb.x} ${vb.y} ${vb.width} ${vb.height}`);

  const desiredW = options.targetWidthPx && options.targetWidthPx > 0 ? options.targetWidthPx : vpWidth;
  const stageW = Math.min(Math.max(Math.round(desiredW), 100), MAX_STAGE_SIDE_PX);
  const stageH = Math.max(Math.round(vpHeight * (stageW / vpWidth)), 1);
  const { adopted, cleanup } = await mountIsolatedSvgStage(root, stageW, stageH, `gstack-verify-stage-${++stageSeq}`);

  try {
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
    const colls = collectNodeAndClusterCollisions(adopted, svgRect, closedBoxes, MAX_REPORTED_DEFECTS);
    const textColls = collectTextTextCollisions(adopted, svgRect, MAX_REPORTED_DEFECTS);

    let clipRes = { defects: [] as VerifyDefect[], clippedPixels: 0, ran: false };
    try {
      clipRes = await runStagedClipRelease(adopted, vb, svgRect, releasePadPx, { width: vpWidth, height: vpHeight });
    } catch {
      clipRes = { defects: [], clippedPixels: 0, ran: false };
    }

    const allDefects = [
      ...oob.defects,
      ...zeroArea,
      ...mermaidText.defects,
      ...generalText.defects,
      ...colls.defects,
      ...textColls.defects,
      ...clipRes.defects,
    ]
      .map(capDefectFields)
      .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "high" ? -1 : 1));
    const earlyCutoff = colls.omitted > 0 || textColls.omitted > 0;
    const totalDefects = allDefects.length + colls.omitted + textColls.omitted;
    const truncatedDefects = Math.max(0, totalDefects - MAX_REPORTED_DEFECTS);
    const defects = allDefects.length > MAX_REPORTED_DEFECTS ? allDefects.slice(0, MAX_REPORTED_DEFECTS) : allDefects;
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
        ...(truncatedDefects > 0
          ? { totalDefects, truncatedDefects, ...(earlyCutoff ? { countIsLowerBound: true } : {}) }
          : {}),
      },
    };
  } finally {
    cleanup();
  }
}
