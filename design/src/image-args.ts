/**
 * Image list parsing for `$D compare`. Accepted forms, in order:
 *   --images-file <path>   JSON array of path strings (lossless; skills use this)
 *   --images '[...]'       JSON array string, only when it starts with `[` and parses as string[]
 *   --images 'dir/*.png'   glob (sorted, case-insensitive .png/.jpg/.jpeg filter)
 *   --images 'a.png,b.png' comma-separated list, or a single path
 */

import fs from "fs";

const IMAGE_EXT_RE = /\.(?:png|jpe?g)$/i;

function parseStringArray(text: string): string[] | null {
  try {
    const value = JSON.parse(text);
    if (Array.isArray(value) && value.every(item => typeof item === "string")) return value;
  } catch {}
  return null;
}

function requireNonEmptyPaths(paths: string[], source: string): string[] {
  const filtered = paths.filter(p => p.trim().length > 0);
  if (filtered.length === 0) {
    throw new Error(`${source} produced no image paths`);
  }
  return filtered;
}

export async function resolveImagePaths(input: string | undefined, imagesFile?: string): Promise<string[]> {
  if (imagesFile) {
    if (typeof imagesFile !== "string") {
      throw new Error("--images-file requires a path to a JSON array of image path strings");
    }
    let text: string;
    try {
      text = fs.readFileSync(imagesFile, "utf-8");
    } catch (err: any) {
      throw new Error(`cannot read --images-file ${imagesFile}: ${err.code || err.message}`);
    }
    const list = parseStringArray(text);
    if (!list) throw new Error(`--images-file ${imagesFile} must contain a JSON array of image path strings`);
    return requireNonEmptyPaths(list, `--images-file ${imagesFile}`);
  }

  if (!input || typeof input !== "string") {
    throw new Error("--images or --images-file is required. Provide a JSON array file, glob pattern or comma-separated paths.");
  }

  if (input.trimStart().startsWith("[")) {
    const list = parseStringArray(input);
    if (list) return requireNonEmptyPaths(list, `--images ${input}`);
  }

  if (input.includes("*")) {
    const glob = new Bun.Glob(input);
    const paths: string[] = [];
    for await (const match of glob.scan({ absolute: true })) {
      if (IMAGE_EXT_RE.test(match)) {
        paths.push(match);
      }
    }
    if (paths.length === 0) {
      throw new Error(`--images glob "${input}" matched no images (.png, .jpg, .jpeg)`);
    }
    return paths.sort();
  }

  const paths = input.split(",").map(p => p.trim());
  return requireNonEmptyPaths(paths, `--images "${input}"`);
}
