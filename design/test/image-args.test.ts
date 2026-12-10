/**
 * `$D compare` image list input: --images-file and JSON arrays carry any path
 * losslessly; glob filtering matches .png/.jpg/.jpeg case-insensitively; and
 * empty or whitespace-only inputs fail loudly instead of writing a 0-option board.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bunIsolationArgs } from "../../lib/bun-isolation";
import { resolveImagePaths } from "../src/image-args";

const CLI_PATH = path.join(import.meta.dir, "..", "src", "cli.ts");
const TINY_PNG = Buffer.from("iVBORw0KGgo=", "base64");

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "design-image-args-")); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function runCompareCli(args: string[], homeDir: string) {
  return spawnSync(process.execPath, [...bunIsolationArgs(), CLI_PATH, "compare", ...args], {
    encoding: "utf8",
    timeout: 30_000,
    env: { PATH: process.env.PATH!, HOME: homeDir },
  });
}

// Value: protects=a path containing a comma and a space reaches compare intact via --images-file; fails_when=the file is split on commas;
//   why_new=Lossless path handoff is new; seam=none
test("--images-file keeps a comma+space path and builds the board", () => {
  const odd = path.join(dir, "round 2, final");
  fs.mkdirSync(odd);
  const images = [path.join(odd, "variant-A-2.png"), path.join(odd, "variant-B.png")];
  for (const img of images) fs.writeFileSync(img, TINY_PNG);
  const list = path.join(odd, "board-images.json");
  fs.writeFileSync(list, JSON.stringify(images));
  const board = path.join(odd, "board.html");
  const r = runCompareCli(["--images-file", list, "--output", board], dir);
  expect(r.status, r.stderr).toBe(0);
  const html = fs.readFileSync(board, "utf8");
  expect(html).toContain('data-variant="A"');
  expect(html).toContain('data-variant="B"');
  expect(html).not.toContain('data-variant="C"');
});

// Value: protects=JSON-array --images input and the unchanged comma form; fails_when=a `[`-prefixed literal path is misparsed or comma input changes;
//   why_new=new input form; seam=none
test("--images: JSON array only when it parses; otherwise comma and literal behavior is unchanged", async () => {
  expect(await resolveImagePaths('["/a, b/x.png","/c.png"]')).toEqual(["/a, b/x.png", "/c.png"]);
  expect(await resolveImagePaths("[draft]/x.png")).toEqual(["[draft]/x.png"]);
  expect(await resolveImagePaths("/a.png, /b.png")).toEqual(["/a.png", "/b.png"]);
  expect(await resolveImagePaths("[1,2]")).toEqual(["[1", "2]"]);
});

// Value: protects=a malformed --images-file fails loudly instead of building an empty board; fails_when=parse errors are swallowed;
//   why_new=new flag; seam=none
test("--images-file must hold a JSON array of strings", async () => {
  const bad = path.join(dir, "bad.json");
  fs.writeFileSync(bad, '{"paths": []}');
  await expect(resolveImagePaths(undefined, bad)).rejects.toThrow("JSON array");
  await expect(resolveImagePaths(undefined, path.join(dir, "none.json"))).rejects.toThrow("cannot read --images-file");
});

// Value: protects=uppercase and mixed-case .PNG/.JPG/.JPEG files matched by --images globs are kept instead of silently dropped; fails_when=extension filter is case-sensitive;
//   why_new=covers case-insensitive glob extension filtering; seam=none
test("--images glob matches .PNG, .JPG, and .JPEG case-insensitively and ignores non-images", async () => {
  const files = ["a.PNG", "b.JPG", "c.JPEG", "d.png", "e.jpg", "f.jpeg", "g.Png", "notes.txt", "anim.webp"];
  for (const name of files) fs.writeFileSync(path.join(dir, name), TINY_PNG);

  const globDir = dir.replace(/\\/g, "/");
  const allMatched = await resolveImagePaths(`${globDir}/*`);
  expect(allMatched.map(p => path.basename(p))).toEqual([
    "a.PNG",
    "b.JPG",
    "c.JPEG",
    "d.png",
    "e.jpg",
    "f.jpeg",
    "g.Png",
  ]);

  const upperPng = await resolveImagePaths(`${globDir}/*.PNG`);
  expect(upperPng.map(p => path.basename(p))).toEqual(["a.PNG"]);
});

// Value: protects=an unmatched --images glob throws naming the pattern instead of returning []; fails_when=glob yields empty array silently;
//   why_new=covers zero-match glob refusal; seam=none
test("--images glob refuses unmatched patterns and non-image-only directories", async () => {
  const globDir = dir.replace(/\\/g, "/");
  const emptyPattern = `${globDir}/*.png`;
  await expect(resolveImagePaths(emptyPattern)).rejects.toThrow(emptyPattern);

  fs.writeFileSync(path.join(dir, "readme.txt"), "not an image");
  const starPattern = `${globDir}/*`;
  await expect(resolveImagePaths(starPattern)).rejects.toThrow(starPattern);
});

// Value: protects=--images-file rejects empty arrays and whitespace-only entries while filtering blank entries; fails_when=empty file list returns [] or keeps blank paths;
//   why_new=covers --images-file empty and whitespace guards; seam=none
test("--images-file refuses [] and whitespace-only arrays and drops blank entries", async () => {
  const emptyFile = path.join(dir, "empty.json");
  fs.writeFileSync(emptyFile, "[]");
  await expect(resolveImagePaths(undefined, emptyFile)).rejects.toThrow(emptyFile);

  const blankFile = path.join(dir, "blank.json");
  fs.writeFileSync(blankFile, JSON.stringify(["", "   ", "\t"]));
  await expect(resolveImagePaths(undefined, blankFile)).rejects.toThrow(blankFile);

  const mixedFile = path.join(dir, "mixed.json");
  fs.writeFileSync(mixedFile, JSON.stringify(["/a.png", "", "  ", "/b.png"]));
  expect(await resolveImagePaths(undefined, mixedFile)).toEqual(["/a.png", "/b.png"]);
});

// Value: protects=--images JSON and comma lists reject empty/whitespace-only inputs and drop blank entries; fails_when=[] or whitespace falls through or returns [];
//   why_new=covers --images JSON and comma empty/whitespace guards; seam=none
test("--images refuses empty JSON arrays and whitespace/empty entries across JSON and comma forms", async () => {
  await expect(resolveImagePaths("[]")).rejects.toThrow("--images []");
  await expect(resolveImagePaths("  []  ")).rejects.toThrow("--images");
  await expect(resolveImagePaths('["", "   "]')).rejects.toThrow("--images");
  expect(await resolveImagePaths('["/a.png", "", "  ", "/b.png"]')).toEqual(["/a.png", "/b.png"]);

  await expect(resolveImagePaths("   ")).rejects.toThrow("--images");
  await expect(resolveImagePaths(", , ")).rejects.toThrow("--images");
  await expect(resolveImagePaths(",")).rejects.toThrow("--images");
  expect(await resolveImagePaths("/a.png, , /b.png,")).toEqual(["/a.png", "/b.png"]);

  await expect(resolveImagePaths(undefined)).rejects.toThrow("--images or --images-file is required");
  await expect(resolveImagePaths("")).rejects.toThrow("--images or --images-file is required");
});

// Value: protects=CLI compare exits non-zero without writing a 0-option board on empty inputs and builds boards for uppercase globs; fails_when=CLI writes an empty board with exit 0;
//   why_new=end-to-end CLI verification for empty-list refusal and uppercase glob board generation; seam=none
test("CLI compare refuses empty lists without writing a board and renders uppercase glob matches", () => {
  const globDir = dir.replace(/\\/g, "/");
  const missingPattern = `${globDir}/*.png`;
  const refusedBoard = path.join(dir, "refused-glob.html");
  const rGlob = runCompareCli(["--images", missingPattern, "--output", refusedBoard], dir);
  expect(rGlob.status).not.toBe(0);
  expect(rGlob.stderr).toContain(missingPattern);
  expect(fs.existsSync(refusedBoard)).toBe(false);

  const emptyFile = path.join(dir, "empty.json");
  fs.writeFileSync(emptyFile, "[]");
  const refusedFileBoard = path.join(dir, "refused-file.html");
  const rFile = runCompareCli(["--images-file", emptyFile, "--output", refusedFileBoard], dir);
  expect(rFile.status).not.toBe(0);
  expect(rFile.stderr).toContain(emptyFile);
  expect(fs.existsSync(refusedFileBoard)).toBe(false);

  fs.writeFileSync(path.join(dir, "first.PNG"), TINY_PNG);
  fs.writeFileSync(path.join(dir, "second.JPG"), TINY_PNG);
  const okBoard = path.join(dir, "upper-board.html");
  const rOk = runCompareCli(["--images", `${globDir}/*`, "--output", okBoard], dir);
  expect(rOk.status, rOk.stderr).toBe(0);
  const html = fs.readFileSync(okBoard, "utf8");
  expect(html).toContain('data-variant="A"');
  expect(html).toContain('data-variant="B"');
});
