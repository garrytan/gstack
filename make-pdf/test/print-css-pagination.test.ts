/**
 * Page-break rules for tall blocks (GST-4220). A table taller than the
 * space left on a page used to move whole to the next page, leaving a nearly
 * blank page 1, and then split a row mid-cell anyway. An uncapped portrait
 * image did the same and spilled a strip onto the next page. Tables now break
 * between rows and images stay within one page.
 */

import { describe, expect, test } from "bun:test";

import { printCss } from "../src/print-css";

const breakAvoidSelectors = (css: string) =>
  css.match(/^(.*) \{ break-inside: avoid; page-break-inside: avoid; \}$/m)![1].split(",").map((s) => s.trim());

describe.each(["plain", "swiss"] as const)("%s: tall blocks never strand a page", (style) => {
  const css = printCss({ style });

  test("a table may break between rows, never inside one", () => {
    expect(breakAvoidSelectors(css)).not.toContain("table");
    expect(css).toContain("tr { break-inside: avoid; page-break-inside: avoid; }");
  });

  test("the header row repeats on every page a table continues onto", () => {
    expect(css).toContain("thead { display: table-header-group; }");
  });

  test("an image is capped to fit one page, keeping its shape", () => {
    expect(css).toContain("img { max-width: 100%; max-height: 6.5in; height: auto; object-fit: contain; }");
  });

  test("a promoted landscape image still fills its page", () => {
    expect(css).toContain(".page-wide img, .page-wide svg { width: 100%; height: auto; max-width: none; max-height: none; }");
  });
});
