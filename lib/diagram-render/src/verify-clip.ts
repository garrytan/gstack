/**
 * Staged overflow-release clipping oracle (in-page Canvas 2D pixel diff).
 *
 * Compares the SVG rendered normally against a cloned SVG with:
 *   1. Root viewBox expanded by a uniform margin with overflow="visible" (catches
 *      strokes, arrowheads/markers, and labels clipped at the viewBox boundary).
 *   2. Selective clip-release for text/label/marker elements only (lifting clipped
 *      <text> via its SVG CTM when an ancestor clip-path also wraps decorative
 *      artwork, so decorative <clipPath> and <mask> gradients stay intact).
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

function hasExplicitClip(el: Element): boolean {
  const htmlEl = el as SVGElement;
  if (el.hasAttribute("clip-path")) return true;
  if (htmlEl.style && htmlEl.style.clipPath && htmlEl.style.clipPath !== "none") return true;
  if (el.getAttribute("overflow") === "hidden") return true;
  if (htmlEl.style && htmlEl.style.overflow === "hidden") return true;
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

  const pushRegion = (el: Element) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 && r.height <= 0) return;
    regions.push({
      x0: Math.max(0, Math.floor(pad + (r.left - svgRect.left) * sx) - 36),
      y0: Math.max(0, Math.floor(pad + (r.top - svgRect.top) * sy) - 24),
      x1: Math.min(fullW - 1, Math.ceil(pad + (r.right - svgRect.left) * sx) + 36),
      y1: Math.min(fullH - 1, Math.ceil(pad + (r.bottom - svgRect.top) * sy) + 24),
    });
  };

  // Strip clip-path / overflow directly on text, label groups, and arrow paths,
  // or lift clipped <text> outside mixed decorative <g clip-path="..."> containers.
  const liveTexts = Array.from(liveSvg.querySelectorAll("text"));
  const cloneTexts = Array.from(releasedClone.querySelectorAll("text"));
  const svgInvCtm = liveSvg.getScreenCTM()?.inverse() ?? null;

  for (let i = 0; i < liveTexts.length && i < cloneTexts.length; i++) {
    const liveT = liveTexts[i] as SVGTextElement;
    const cloneT = cloneTexts[i] as SVGTextElement;
    if (hasExplicitClip(cloneT)) {
      cloneT.removeAttribute("clip-path");
      cloneT.style.clipPath = "none";
      pushRegion(liveT);
    }
    let clippedByAncestor = false;
    let cur: Element | null = liveT.parentElement;
    while (cur && cur !== liveSvg) {
      if (hasExplicitClip(cur)) {
        clippedByAncestor = true;
        break;
      }
      cur = cur.parentElement;
    }
    if (clippedByAncestor && svgInvCtm) {
      const ctm = liveT.getScreenCTM();
      if (ctm) {
        const m = svgInvCtm.multiply(ctm);
        const lifted = cloneT.cloneNode(true) as SVGTextElement;
        lifted.removeAttribute("clip-path");
        lifted.style.clipPath = "none";
        lifted.setAttribute("transform", `matrix(${m.a} ${m.b} ${m.c} ${m.d} ${m.e} ${m.f})`);
        cloneT.remove();
        releasedClone.appendChild(lifted);
        pushRegion(liveT);
      }
    }
  }

  for (const m of Array.from(releasedClone.querySelectorAll("marker"))) {
    m.setAttribute("overflow", "visible");
  }
  const liveArrows = Array.from(liveSvg.querySelectorAll("[marker-end], [marker-start], [marker-mid]"));
  const cloneArrows = Array.from(releasedClone.querySelectorAll("[marker-end], [marker-start], [marker-mid]"));
  for (let i = 0; i < cloneArrows.length && i < liveArrows.length; i++) {
    const cEl = cloneArrows[i] as SVGElement;
    if (hasExplicitClip(cEl)) {
      cEl.removeAttribute("clip-path");
      cEl.style.clipPath = "none";
      pushRegion(liveArrows[i]);
    }
  }
  return regions;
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

  const normalClone = svg.cloneNode(true) as SVGSVGElement;
  normalClone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  normalClone.setAttribute("viewBox", `${vb.x} ${vb.y} ${vb.width} ${vb.height}`);
  normalClone.setAttribute("width", String(innerW));
  normalClone.setAttribute("height", String(innerH));
  normalClone.setAttribute("preserveAspectRatio", "none");
  normalClone.setAttribute("overflow", "hidden");
  normalClone.style.overflow = "hidden";

  const releasedClone = svg.cloneNode(true) as SVGSVGElement;
  releasedClone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  releasedClone.setAttribute(
    "viewBox",
    `${vb.x - vbPadX} ${vb.y - vbPadY} ${vb.width + vbPadX * 2} ${vb.height + vbPadY * 2}`,
  );
  releasedClone.setAttribute("width", String(fullW));
  releasedClone.setAttribute("height", String(fullH));
  releasedClone.setAttribute("preserveAspectRatio", "none");
  releasedClone.setAttribute("overflow", "visible");
  releasedClone.style.overflow = "visible";

  const localRegions = applySelectiveClipRelease(svg, releasedClone, svgRect, innerW, innerH, pad);
  const serializer = new XMLSerializer();
  const [normalImg, releasedImg] = await Promise.all([
    renderSvgToImage(serializer.serializeToString(normalClone)),
    renderSvgToImage(serializer.serializeToString(releasedClone)),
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
  ctxN.drawImage(normalImg, pad, pad, innerW, innerH);

  ctxR.fillStyle = "#ffffff";
  ctxR.fillRect(0, 0, fullW, fullH);
  ctxR.drawImage(releasedImg, 0, 0, fullW, fullH);

  const dN = ctxN.getImageData(0, 0, fullW, fullH).data;
  const dR = ctxR.getImageData(0, 0, fullW, fullH).data;
  const { marginDiff, internalDiff, sides } = diffCanvases(
    dN,
    dR,
    fullW,
    fullH,
    innerW,
    innerH,
    pad,
    localRegions,
  );

  const defects: ClipDefect[] = [];
  if (marginDiff >= MIN_CLIPPED_PIXELS) {
    defects.push({
      code: "clipped-overflow",
      severity: "high",
      message: `Staged overflow-release revealed ${marginDiff} clipped pixels outside viewBox (${sides.join(", ")})`,
      clippedPixels: marginDiff,
    });
  }
  if (internalDiff >= MIN_CLIPPED_PIXELS) {
    defects.push({
      code: "clipped-overflow",
      severity: "high",
      message: `Selective clip-release revealed ${internalDiff} clipped pixels inside text/marker containers`,
      clippedPixels: internalDiff,
    });
  }
  return { defects, clippedPixels: marginDiff + internalDiff, ran: true };
}
