/**
 * Pagination gate (GST-4220): tall blocks on real PDFs.
 *
 *   - a 10-row table taller than a page starts on page 1 under a short intro,
 *     repeats its header row on the next page and breaks only between rows;
 *   - a 900x1200 portrait image under a title and subtitle stays on page 1,
 *     drawn once, at most 6.5in tall, with or without {width=full};
 *   - with margins that leave a 6in content box, the image still prints once.
 */

import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { resolvePopplerTool, resolvePdftotext } from "../../src/pdftotext";
import { browserAvailable, NO_BROWSER_REASON } from "../../../test/helpers/browser-available";

const FIXTURES = path.resolve(__dirname, "../fixtures");
const ROOT = path.resolve(__dirname, "../../..");
const PDF_BIN = path.join(ROOT, "make-pdf/dist/pdf");
const CHILD_TIMEOUT_MS = 60_000;
const ROW_MARKERS = Array.from({ length: 10 }, (_, i) => `k${String(i + 1).padStart(2, "0")}`);

function prerequisitesAvailable(): { ok: true } | { ok: false; reason: string } {
  if (!fs.existsSync(PDF_BIN)) return { ok: false, reason: `make-pdf binary missing (${PDF_BIN}). Run bun run build.` };
  if (!browserAvailable()) return { ok: false, reason: NO_BROWSER_REASON };
  try { resolvePdftotext(); } catch (err: any) { return { ok: false, reason: err.message }; }
  if (!resolvePopplerTool("pdfimages")) return { ok: false, reason: "pdfimages not found." };
  return { ok: true };
}

function render(dir: string, fixture: string, args: string[]): string {
  const out = path.join(dir, `${path.basename(fixture, ".md")}-${args.join("") || "swiss"}.pdf`);
  execFileSync(PDF_BIN, ["generate", path.join(FIXTURES, fixture), out, "--quiet", ...args], { encoding: "utf8", timeout: CHILD_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
  return out;
}

/** Every word in the PDF with the page it prints on. */
function words(pdf: string): Array<{ page: number; text: string }> {
  const xml = execFileSync(resolvePopplerTool("pdftotext")!, ["-bbox", pdf, "-"], { encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
  const out: Array<{ page: number; text: string }> = [];
  let page = 0;
  for (const chunk of xml.split(/(?=<page )/)) {
    if (!chunk.startsWith("<page ")) continue;
    page++;
    for (const m of chunk.matchAll(/<word[^>]*>([^<]*)<\/word>/g)) out.push({ page, text: m[1] });
  }
  return out;
}

/** pdfimages -list rows: the page each image is drawn on and its placed size in inches. */
function images(pdf: string): Array<{ page: number; wIn: number; hIn: number }> {
  const list = execFileSync(resolvePopplerTool("pdfimages")!, ["-list", pdf], { encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
  return list.split("\n").slice(2).filter((l) => l.trim()).map((l) => {
    const c = l.trim().split(/\s+/);
    return { page: +c[0], wIn: +c[3] / +c[12], hIn: +c[4] / +c[13] };
  });
}

describe("pagination gate", () => {
  const avail = prerequisitesAvailable();
  const dir = avail.ok ? fs.mkdtempSync(path.join(os.tmpdir(), "make-pdf-pagination-")) : "";

  for (const args of [[], ["--style", "plain"]]) {
    const label = args.length ? "plain" : "swiss";

    test.skipIf(!avail.ok)(`${label}: a table taller than a page starts on page 1, repeats its header and breaks between rows`, () => {
      if (!avail.ok) return;
      const ws = words(render(dir, "pagination-table.md", args));
      const pagesOf = (marker: string) => [...new Set(ws.filter((w) => w.text === marker).map((w) => w.page))];

      for (const marker of ROW_MARKERS) {
        expect({ marker, cells: ws.filter((w) => w.text === marker).length }).toEqual({ marker, cells: 4 });
        expect({ marker, pages: pagesOf(marker).length }).toEqual({ marker, pages: 1 });
      }
      const rowPages = ROW_MARKERS.map((m) => pagesOf(m)[0]);
      const onFirst = rowPages.filter((p) => p === 1).length;
      expect(onFirst).toBeGreaterThanOrEqual(3);
      expect(onFirst).toBeLessThan(ROW_MARKERS.length);

      for (const page of new Set(rowPages)) {
        expect({ page, header: ws.some((w) => w.page === page && w.text === "Niche") }).toEqual({ page, header: true });
      }
    }, 120000);

    for (const fixture of ["pagination-portrait.md", "pagination-portrait-full.md"]) {
      test.skipIf(!avail.ok)(`${label}: ${fixture} keeps a 900x1200 portrait image on page 1 under its title, in one piece`, () => {
        if (!avail.ok) return;
        const pdf = render(dir, fixture, args);
        const placed = images(pdf);
        expect(placed.length).toBe(1);
        expect(placed[0].page).toBe(1);
        expect(placed[0].hIn).toBeLessThanOrEqual(6.55);
        expect(placed[0].wIn / placed[0].hIn).toBeCloseTo(900 / 1200, 2);
        const ws = words(pdf);
        expect(ws.find((w) => w.text === "Portrait")?.page).toBe(1);
        expect(ws.find((w) => w.text === "subtitle")?.page).toBe(1);
      }, 120000);
    }

    test.skipIf(!avail.ok)(`${label}: with 2.5in top and bottom margins the portrait image still prints in one piece`, () => {
      if (!avail.ok) return;
      const placed = images(render(dir, "pagination-portrait-full.md", [...args, "--margin-top", "2.5in", "--margin-bottom", "2.5in"]));
      expect(placed.length).toBe(1);
      expect(placed[0].hIn).toBeLessThanOrEqual(6.05);
    }, 120000);
  }
});
