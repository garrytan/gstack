/**
 * Standalone browser entry for window.__verifyDiagram.
 *
 * Built as a separate IIFE chunk and appended to dist/diagram-render.html by
 * scripts/build.ts so edits to the SVG verifier do not perturb the minified
 * mermaid + excalidraw bundle chunk.
 */
import { verifyDiagramSvg, type VerifyDiagramOptions, type VerifyDiagramReport } from "./verify-svg";

declare global {
  interface Window {
    __verifyDiagram: (svgText: string, options?: VerifyDiagramOptions) => Promise<VerifyDiagramReport>;
  }
}

window.__verifyDiagram = verifyDiagramSvg;
