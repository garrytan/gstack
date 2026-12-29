/**
 * Pure deterministic image measurement and visual-grid utilities for
 * gstack-design-measure: sRGB k-means palette extraction, labelled pixel-grid
 * overlay, nearest-neighbor region crop, 3x3 mean RGB/hex eyedropper, and
 * full-page screenshot slicing.
 *
 * Clean-room TypeScript port of ibelick/skills (skills/extract-taste/measure.mjs
 * at aa3806d9, MIT, Copyright (c) 2026 Julien Thibeaut; see NOTICE.md and
 * licenses/MIT-ibelick.txt). Runs directly on sharp RGBA pixel buffers with a
 * built-in 5x7 bitmap font so image commands need no headless browser.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import sharp from 'sharp';

export const ALLOWED_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif']);
export const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
export const MAX_INPUT_PIXELS = 64_000_000;
const MAX_GRID_SIDE = 1800;
const MAX_CROP_SIDE = 2400;
const MAX_KMEANS_SAMPLES = 40_000;
const MERGE_DISTANCE = 18;

export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface PaletteSwatch {
  hex: string;
  rgb: [number, number, number];
  share: number;
  lum: number;
  sat: number;
}

export interface ImagePaletteResult {
  file: string;
  width: number;
  height: number;
  lightPct: number;
  darkPct: number;
  palette: PaletteSwatch[];
  gridPath?: string;
}

export interface GridResult {
  outPath: string;
  width: number;
  height: number;
  outWidth: number;
  outHeight: number;
  step: number;
  scale: number;
}

export interface CropBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CropResult {
  outPath: string;
  box: CropBox;
  zoom: number;
  outWidth: number;
  outHeight: number;
  step: number;
}

export interface PickPoint {
  x: number;
  y: number;
}

export interface PickColorResult {
  x: number;
  y: number;
  hex: string;
  rgb: [number, number, number];
  samples: number;
}

const FONT_5X7: Record<string, readonly number[]> = {
  '0': [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
  '1': [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  '2': [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111],
  '3': [0b01110, 0b10001, 0b00001, 0b00110, 0b00001, 0b10001, 0b01110],
  '4': [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
  '5': [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
  '6': [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
  '7': [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
  '8': [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
  '9': [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100],
  '-': [0b00000, 0b00000, 0b00000, 0b11111, 0b00000, 0b00000, 0b00000],
};

export function validateSafePath(raw: string, label: string): string {
  if (!raw || typeof raw !== 'string') throw new Error(`${label} path is required.`);
  if (raw.includes('\0')) throw new Error(`${label} path contains a NUL byte.`);
  return path.resolve(raw);
}

export function validateImageInputPath(raw: string): string {
  const resolved = validateSafePath(raw, 'Input image');
  const ext = path.extname(resolved).toLowerCase();
  if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
    throw new Error(`Unsupported image format "${ext || '(none)'}". Use PNG, JPEG, WebP, GIF, or AVIF.`);
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`Input image not found: ${resolved}`);
  }
  if (!stat.isFile()) throw new Error(`Input image is not a regular file: ${resolved}`);
  if (stat.size > MAX_IMAGE_BYTES) {
    throw new Error(`Input image exceeds ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))} MB limit (${stat.size} bytes).`);
  }
  return resolved;
}

function realpathOrNull(p: string): string | null {
  try { return fs.realpathSync(p); } catch { return null; }
}

/** Refuse symlinks on output file paths so untrusted temp entries cannot redirect writes. */
export function assertNotSymlink(filePath: string): void {
  try {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink()) throw new Error(`Refusing to write through symbolic link: ${filePath}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

function assertSafeExistingTempAncestors(targetDir: string): void {
  const tmpRoots = [realpathOrNull(os.tmpdir()), realpathOrNull('/tmp')].filter((x): x is string => Boolean(x));
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  let cur = targetDir;
  const seen = new Set<string>();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    let lst: fs.Stats | null = null;
    try { lst = fs.lstatSync(cur); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (lst) {
      const parentReal = realpathOrNull(path.dirname(cur));
      const underTmp = Boolean(parentReal && tmpRoots.some((r) => parentReal === r || parentReal.startsWith(r + path.sep)));
      if (underTmp) {
        if (lst.isSymbolicLink()) throw new Error(`Output directory ancestor in shared temp must not be a symbolic link: ${cur}`);
        if (myUid !== null && lst.uid !== myUid) {
          throw new Error(`Output directory in shared temp is not owned by the current user: ${cur}`);
        }
      }
    }
    const next = path.dirname(cur);
    if (next === cur) break;
    cur = next;
  }
}

/** Ensure an output directory is safe (no symlink, owner-checked in shared temp including ancestors) and create it. */
export function ensureSafeOutputDir(rawDir: string, privateMode = false): string {
  const resolved = validateSafePath(rawDir, 'Output directory');
  let exists = false;
  try {
    const lst = fs.lstatSync(resolved);
    if (lst.isSymbolicLink()) throw new Error(`Output directory must not be a symbolic link: ${resolved}`);
    if (!lst.isDirectory()) throw new Error(`Output path exists and is not a directory: ${resolved}`);
    exists = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  assertSafeExistingTempAncestors(resolved);
  if (!exists) {
    fs.mkdirSync(resolved, privateMode ? { recursive: true, mode: 0o700 } : { recursive: true });
  }
  const post = fs.lstatSync(resolved);
  if (post.isSymbolicLink() || !post.isDirectory()) {
    throw new Error(`Output path is not a safe directory: ${resolved}`);
  }
  return resolved;
}

/** Refuse writing an output file onto the same path, realpath, or inode (hard link) as the input image. */
export function assertDistinctPaths(inputPath: string, outPath: string): void {
  const inResolved = path.resolve(inputPath);
  const outResolved = path.resolve(outPath);
  if (inResolved === outResolved) {
    throw new Error('Output path matches input image; choose a different output path or directory.');
  }
  const inReal = realpathOrNull(inResolved);
  const outReal = realpathOrNull(outResolved);
  if (inReal && outReal && inReal === outReal) {
    throw new Error('Output path resolves to the same file as the input image; choose a different output path.');
  }
  try {
    const inSt = fs.statSync(inResolved);
    const outSt = fs.lstatSync(outResolved);
    if (!outSt.isSymbolicLink() && inSt.dev === outSt.dev && inSt.ino === outSt.ino && inSt.ino !== 0) {
      throw new Error('Output path is hard-linked to the input image; choose a different output path.');
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/** Atomically write a file via a unique sibling temp file + rename so symlinks and hard-linked targets are never overwritten in place. */
export function writeAtomicFile(outPath: string, data: string | Buffer, mode = 0o600): void {
  const resolved = path.resolve(outPath);
  assertNotSymlink(resolved);
  const tmpPath = path.join(path.dirname(resolved), `.gstack-dm-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, mode);
  let closed = false;
  try {
    try { fs.fchmodSync(fd, mode); } catch {}
    fs.writeFileSync(fd, data);
    fs.closeSync(fd);
    closed = true;
    assertNotSymlink(resolved);
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    if (!closed) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

export function validateOutputFilePath(raw: string): string {
  const resolved = validateSafePath(raw, 'Output');
  assertNotSymlink(resolved);
  try {
    if (fs.statSync(resolved).isDirectory()) {
      throw new Error(`Output path is an existing directory, expected a file: ${resolved}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  return resolved;
}

export function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${clamp(r)}${clamp(g)}${clamp(b)}`;
}

export function luminance255(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function saturationPct(r: number, g: number, b: number): number {
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  return mx === 0 ? 0 : Math.round(((mx - mn) / mx) * 100);
}

function sqDist(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  const dr = a[0] - b[0];
  const dg = a[1] - b[1];
  const db = a[2] - b[2];
  return dr * dr + dg * dg + db * db;
}

export async function loadImagePixels(filePath: string): Promise<RgbaImage> {
  const resolved = validateImageInputPath(filePath);
  const { data, info } = await sharp(resolved, { limitInputPixels: MAX_INPUT_PIXELS })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
}

export async function writeRgbaPng(img: RgbaImage, outPath: string): Promise<void> {
  const resolved = validateOutputFilePath(outPath);
  ensureSafeOutputDir(path.dirname(resolved));
  assertNotSymlink(resolved);
  const buf = await sharp(Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength), {
    raw: { width: img.width, height: img.height, channels: 4 },
  }).png().toBuffer();
  writeAtomicFile(resolved, buf);
}

function sampleOpaquePixels(img: RgbaImage): [number, number, number][] {
  const total = img.width * img.height;
  const stride = Math.max(1, Math.ceil(Math.sqrt(total / MAX_KMEANS_SAMPLES)));
  const tilesX = Math.max(1, Math.ceil(img.width / stride));
  const samples: [number, number, number][] = [];
  for (let ty = 0, y = 0; y < img.height; ty++, y += stride) {
    for (let tx = 0, x = 0; x < img.width; tx++, x += stride) {
      let sx = x;
      let sy = y;
      if (stride > 1) {
        const k = ty * tilesX + tx + 1;
        const ox = Math.floor(((k * 0.7548776662466927) % 1) * stride);
        const oy = Math.floor(((k * 0.5698402909980532) % 1) * stride);
        sx = Math.min(img.width - 1, x + ox);
        sy = Math.min(img.height - 1, y + oy);
      }
      const i = (sy * img.width + sx) * 4;
      if (img.data[i + 3] < 16) continue;
      samples.push([img.data[i], img.data[i + 1], img.data[i + 2]]);
    }
  }
  return samples;
}

function seedCentroids(samples: readonly [number, number, number][], k: number): [number, number, number][] {
  const bins = new Map<number, { count: number; r: number; g: number; b: number }>();
  for (const [r, g, b] of samples) {
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const cur = bins.get(key) ?? { count: 0, r: 0, g: 0, b: 0 };
    cur.count += 1; cur.r += r; cur.g += g; cur.b += b;
    bins.set(key, cur);
  }
  let bestKey = -1;
  let bestCount = -1;
  for (const [key, bin] of bins) {
    if (bin.count > bestCount || (bin.count === bestCount && key < bestKey)) {
      bestKey = key; bestCount = bin.count;
    }
  }
  const firstBin = bins.get(bestKey)!;
  const centroids: [number, number, number][] = [
    [firstBin.r / firstBin.count, firstBin.g / firstBin.count, firstBin.b / firstBin.count],
  ];
  const minDist = new Float64Array(samples.length).fill(Infinity);
  while (centroids.length < k) {
    const latest = centroids[centroids.length - 1];
    let farIdx = -1;
    let farDist = -1;
    for (let i = 0; i < samples.length; i++) {
      const d = sqDist(samples[i], latest);
      if (d < minDist[i]) minDist[i] = d;
      if (minDist[i] > farDist) { farDist = minDist[i]; farIdx = i; }
    }
    if (farIdx < 0 || farDist <= 0) break;
    const p = samples[farIdx];
    centroids.push([p[0], p[1], p[2]]);
  }
  return centroids;
}

export function extractPaletteFromPixels(img: RgbaImage, file: string, maxColors = 10): ImagePaletteResult {
  const k = Math.max(1, Math.min(24, Math.floor(maxColors)));
  const samples = sampleOpaquePixels(img);
  if (samples.length === 0) {
    return { file, width: img.width, height: img.height, lightPct: 0, darkPct: 0, palette: [] };
  }
  const centroids = seedCentroids(samples, k);
  const assign = new Int32Array(samples.length);
  for (let iter = 0; iter < 16; iter++) {
    const sums = centroids.map(() => [0, 0, 0, 0]);
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      let best = 0;
      let bestD = sqDist(s, centroids[0]);
      for (let c = 1; c < centroids.length; c++) {
        const d = sqDist(s, centroids[c]);
        if (d < bestD) { bestD = d; best = c; }
      }
      assign[i] = best;
      sums[best][0] += s[0]; sums[best][1] += s[1]; sums[best][2] += s[2]; sums[best][3] += 1;
    }
    let maxShift = 0;
    for (let c = 0; c < centroids.length; c++) {
      const n = sums[c][3];
      if (n === 0) continue;
      const next: [number, number, number] = [sums[c][0] / n, sums[c][1] / n, sums[c][2] / n];
      const shift = sqDist(centroids[c], next);
      if (shift > maxShift) maxShift = shift;
      centroids[c] = next;
    }
    if (maxShift < 0.25) break;
  }
  const counts = new Int32Array(centroids.length);
  for (let i = 0; i < assign.length; i++) counts[assign[i]] += 1;
  const rawClusters = centroids
    .map((c, idx) => ({ rgb: c, count: counts[idx] }))
    .filter((c) => c.count > 0)
    .sort((a, b) => b.count - a.count);

  const merged: { rgb: [number, number, number]; count: number }[] = [];
  for (const cluster of rawClusters) {
    const near = merged.find((m) => Math.sqrt(sqDist(m.rgb, cluster.rgb)) < MERGE_DISTANCE);
    if (near) {
      if (cluster.count >= near.count * 0.25) {
        const totalCount = near.count + cluster.count;
        near.rgb = [
          (near.rgb[0] * near.count + cluster.rgb[0] * cluster.count) / totalCount,
          (near.rgb[1] * near.count + cluster.rgb[1] * cluster.count) / totalCount,
          (near.rgb[2] * near.count + cluster.rgb[2] * cluster.count) / totalCount,
        ];
      }
      near.count += cluster.count;
    } else {
      merged.push({ rgb: [cluster.rgb[0], cluster.rgb[1], cluster.rgb[2]], count: cluster.count });
    }
  }
  const total = samples.length;
  let light = 0;
  let dark = 0;
  for (const [r, g, b] of samples) {
    const l = luminance255(r, g, b);
    if (l > 160) light += 1;
    else if (l < 60) dark += 1;
  }
  const palette: PaletteSwatch[] = merged
    .sort((a, b) => b.count - a.count)
    .map((m) => {
      const rgb: [number, number, number] = [Math.round(m.rgb[0]), Math.round(m.rgb[1]), Math.round(m.rgb[2])];
      return {
        hex: rgbToHex(rgb[0], rgb[1], rgb[2]),
        rgb,
        share: Math.round((m.count / total) * 1000) / 10,
        lum: Math.round(luminance255(rgb[0], rgb[1], rgb[2]) / 2.55),
        sat: saturationPct(rgb[0], rgb[1], rgb[2]),
      };
    });
  return {
    file,
    width: img.width,
    height: img.height,
    lightPct: Math.round((light / total) * 100),
    darkPct: Math.round((dark / total) * 100),
    palette,
  };
}

function blendPixel(img: RgbaImage, x: number, y: number, r: number, g: number, b: number, alpha: number): void {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) return;
  const i = (y * img.width + x) * 4;
  const inv = 1 - alpha;
  img.data[i] = Math.round(r * alpha + img.data[i] * inv);
  img.data[i + 1] = Math.round(g * alpha + img.data[i + 1] * inv);
  img.data[i + 2] = Math.round(b * alpha + img.data[i + 2] * inv);
  img.data[i + 3] = 255;
}

function fillRect(img: RgbaImage, x: number, y: number, w: number, h: number, r: number, g: number, b: number, a: number): void {
  for (let py = y; py < y + h; py++) {
    for (let px = x; px < x + w; px++) blendPixel(img, px, py, r, g, b, a);
  }
}

function drawLabel(img: RgbaImage, x: number, y: number, text: string): void {
  const padX = 3;
  const padY = 2;
  const glyphW = 6;
  const boxW = text.length * glyphW - 1 + padX * 2;
  const boxH = 7 + padY * 2;
  const bx = Math.max(0, Math.min(img.width - boxW, x));
  const by = Math.max(0, Math.min(img.height - boxH, y));
  fillRect(img, bx, by, boxW, boxH, 15, 18, 24, 0.85);
  let cx = bx + padX;
  for (const ch of text) {
    const rows = FONT_5X7[ch];
    if (rows) {
      for (let ry = 0; ry < 7; ry++) {
        for (let rx = 0; rx < 5; rx++) {
          if ((rows[ry] >> (4 - rx)) & 1) blendPixel(img, cx + rx, by + padY + ry, 255, 255, 255, 1);
        }
      }
    }
    cx += glyphW;
  }
}

export function chooseGridStep(scale: number, minPixels = 36, override?: number): number {
  if (override !== undefined) {
    if (!Number.isInteger(override) || override <= 0) throw new Error('--step must be a positive integer.');
    return override;
  }
  const steps = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000];
  return steps.find((s) => s * scale >= minPixels) ?? 1000;
}

export function renderGridOverlay(img: RgbaImage, sx: number, sy: number, sw: number, sh: number, scale: number, step: number): void {
  const firstX = Math.ceil(sx / step) * step;
  for (let gx = firstX; gx < sx + sw; gx += step) {
    const px = Math.round((gx - sx) * scale);
    for (let py = 0; py < img.height; py++) {
      blendPixel(img, px, py, 20, 24, 30, 0.45);
      if (px + 1 < img.width) blendPixel(img, px + 1, py, 255, 255, 255, 0.3);
    }
    drawLabel(img, px + 2, 2, String(gx));
  }
  const firstY = Math.ceil(sy / step) * step;
  for (let gy = firstY; gy < sy + sh; gy += step) {
    const py = Math.round((gy - sy) * scale);
    for (let px = 0; px < img.width; px++) {
      blendPixel(img, px, py, 20, 24, 30, 0.45);
      if (py + 1 < img.height) blendPixel(img, px, py + 1, 255, 255, 255, 0.3);
    }
    if (py > 14) drawLabel(img, 2, py + 2, String(gy));
  }
}

function resizeNearest(src: RgbaImage, sx: number, sy: number, sw: number, sh: number, outW: number, outH: number): RgbaImage {
  const out = new Uint8Array(outW * outH * 4);
  for (let oy = 0; oy < outH; oy++) {
    const iy = sy + Math.min(sh - 1, Math.floor((oy * sh) / outH));
    for (let ox = 0; ox < outW; ox++) {
      const ix = sx + Math.min(sw - 1, Math.floor((ox * sw) / outW));
      const si = (iy * src.width + ix) * 4;
      const di = (oy * outW + ox) * 4;
      out[di] = src.data[si];
      out[di + 1] = src.data[si + 1];
      out[di + 2] = src.data[si + 2];
      out[di + 3] = src.data[si + 3];
    }
  }
  return { width: outW, height: outH, data: out };
}

export async function renderGridImage(filePath: string, outPath: string, stepOverride?: number): Promise<GridResult> {
  const resolvedIn = validateImageInputPath(filePath);
  const resolvedOut = validateOutputFilePath(outPath);
  assertDistinctPaths(resolvedIn, resolvedOut);
  const src = await loadImagePixels(resolvedIn);
  const scale = Math.min(1, MAX_GRID_SIDE / Math.max(src.width, src.height));
  const outW = Math.max(1, Math.round(src.width * scale));
  const outH = Math.max(1, Math.round(src.height * scale));
  const canvas = scale < 1
    ? resizeNearest(src, 0, 0, src.width, src.height, outW, outH)
    : { width: src.width, height: src.height, data: new Uint8Array(src.data) };
  const step = chooseGridStep(scale, 50, stepOverride);
  renderGridOverlay(canvas, 0, 0, src.width, src.height, scale, step);
  await writeRgbaPng(canvas, resolvedOut);
  return { outPath: resolvedOut, width: src.width, height: src.height, outWidth: outW, outHeight: outH, step, scale };
}

export function parseCropBox(raw: string): CropBox {
  const parts = raw.split(',').map((s) => Number(s.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || !Number.isInteger(n))) {
    throw new Error('Give the crop region as integer x,y,w,h in source pixels (read coordinates from grid).');
  }
  const [x, y, w, h] = parts;
  if (x < 0 || y < 0 || w <= 0 || h <= 0) {
    throw new Error('Crop region requires x >= 0, y >= 0, w > 0, h > 0.');
  }
  return { x, y, w, h };
}

export async function cropImage(filePath: string, boxRaw: string, outPath: string, zoom = 4): Promise<CropResult> {
  const box = parseCropBox(boxRaw);
  if (!Number.isFinite(zoom) || zoom <= 0 || zoom > 32) {
    throw new Error('--zoom must be a finite number in (0, 32].');
  }
  if (box.w > MAX_CROP_SIDE || box.h > MAX_CROP_SIDE) {
    throw new Error(`Crop region ${box.w}x${box.h} exceeds the ${MAX_CROP_SIDE}px output limit; crop a smaller region.`);
  }
  const resolvedIn = validateImageInputPath(filePath);
  const resolvedOut = validateOutputFilePath(outPath);
  assertDistinctPaths(resolvedIn, resolvedOut);
  const src = await loadImagePixels(resolvedIn);
  if (box.x + box.w > src.width || box.y + box.h > src.height) {
    throw new Error(`Crop region ${box.x},${box.y},${box.w},${box.h} exceeds image bounds ${src.width}x${src.height}.`);
  }
  const effectiveZoom = Math.min(zoom, MAX_CROP_SIDE / box.w, MAX_CROP_SIDE / box.h);
  const outW = Math.max(1, Math.round(box.w * effectiveZoom));
  const outH = Math.max(1, Math.round(box.h * effectiveZoom));
  const zoomed = resizeNearest(src, box.x, box.y, box.w, box.h, outW, outH);
  const step = chooseGridStep(effectiveZoom, 36);
  renderGridOverlay(zoomed, box.x, box.y, box.w, box.h, effectiveZoom, step);
  await writeRgbaPng(zoomed, resolvedOut);
  return { outPath: resolvedOut, box, zoom: effectiveZoom, outWidth: outW, outHeight: outH, step };
}

export function parsePickPoints(rawPoints: readonly string[]): PickPoint[] {
  if (rawPoints.length === 0) throw new Error('Give at least one point as x,y in source pixels.');
  return rawPoints.map((raw) => {
    const parts = raw.split(',').map((s) => Number(s.trim()));
    if (parts.length !== 2 || parts.some((n) => !Number.isFinite(n) || !Number.isInteger(n))) {
      throw new Error(`Invalid point "${raw}". Give points as integer x,y in source pixels.`);
    }
    return { x: parts[0], y: parts[1] };
  });
}

export function pickColorAtPixels(img: RgbaImage, points: readonly PickPoint[]): PickColorResult[] {
  return points.map(({ x, y }) => {
    if (x < 0 || y < 0 || x >= img.width || y >= img.height) {
      throw new Error(`Point ${x},${y} is outside image bounds ${img.width}x${img.height}.`);
    }
    const x0 = Math.max(0, x - 1);
    const x1 = Math.min(img.width - 1, x + 1);
    const y0 = Math.max(0, y - 1);
    const y1 = Math.min(img.height - 1, y + 1);
    let r = 0, g = 0, b = 0, n = 0;
    for (let py = y0; py <= y1; py++) {
      for (let px = x0; px <= x1; px++) {
        const i = (py * img.width + px) * 4;
        r += img.data[i]; g += img.data[i + 1]; b += img.data[i + 2]; n += 1;
      }
    }
    const rgb: [number, number, number] = [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
    return { x, y, hex: rgbToHex(rgb[0], rgb[1], rgb[2]), rgb, samples: n };
  });
}

export async function pickColors(filePath: string, rawPoints: readonly string[]): Promise<PickColorResult[]> {
  const points = parsePickPoints(rawPoints);
  const img = await loadImagePixels(filePath);
  return pickColorAtPixels(img, points);
}

export async function measureImage(filePath: string, outDirRaw: string, maxColors = 10): Promise<ImagePaletteResult> {
  if (!Number.isInteger(maxColors) || maxColors < 1 || maxColors > 24) {
    throw new Error('--colors must be an integer between 1 and 24.');
  }
  const resolvedIn = validateImageInputPath(filePath);
  const outDir = ensureSafeOutputDir(outDirRaw);
  const gridPath = path.join(outDir, 'grid.png');
  assertDistinctPaths(resolvedIn, gridPath);
  const palettePath = path.join(outDir, 'palette.json');
  assertDistinctPaths(resolvedIn, palettePath);
  assertNotSymlink(palettePath);
  const img = await loadImagePixels(resolvedIn);
  const result = extractPaletteFromPixels(img, resolvedIn, maxColors);
  await renderGridImage(resolvedIn, gridPath);
  result.gridPath = gridPath;
  writeAtomicFile(palettePath, JSON.stringify(result, null, 2) + '\n');
  return result;
}

export function formatPaletteText(result: ImagePaletteResult): string {
  const lines = [
    `${result.file} · ${result.width}x${result.height} · ${result.lightPct}% light, ${result.darkPct}% dark pixels`,
    'hex       share  lum  sat',
    ...result.palette.map((p) => `${p.hex}  ${p.share.toFixed(1).padStart(5)}%  ${String(p.lum).padStart(3)}  ${String(p.sat).padStart(3)}`),
  ];
  if (result.gridPath) lines.push(`grid: ${result.gridPath}`);
  return lines.join('\n');
}

export async function sliceFullPagePng(
  pngBuf: Buffer,
  outDir: string,
  prefix: string,
  sliceHeight: number,
  maxSlices: number,
): Promise<{ files: string[]; width: number; height: number }> {
  const meta = await sharp(pngBuf, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (width <= 0 || height <= 0) return { files: [], width, height };
  ensureSafeOutputDir(outDir, true);
  const count = Math.min(maxSlices, Math.max(1, Math.ceil(height / sliceHeight)));
  const files: string[] = [];
  for (let i = 0; i < count; i++) {
    const top = i * sliceHeight;
    const h = Math.min(sliceHeight, height - top);
    if (h <= 0) break;
    const outPath = path.join(outDir, `${prefix}-${i + 1}.png`);
    const sliceBuf = await sharp(pngBuf, { limitInputPixels: MAX_INPUT_PIXELS })
      .extract({ left: 0, top, width, height: h })
      .png()
      .toBuffer();
    writeAtomicFile(outPath, sliceBuf, 0o600);
    files.push(outPath);
  }
  return { files, width, height };
}

export async function cropPngRegion(
  pngBuf: Buffer,
  outPath: string,
  rect: { x: number; y: number; w: number; h: number },
  pad = 24,
  scale = 1,
): Promise<string | null> {
  const meta = await sharp(pngBuf, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
  const imgW = meta.width ?? 0;
  const imgH = meta.height ?? 0;
  if (imgW <= 0 || imgH <= 0) return null;
  const left = Math.max(0, Math.floor((rect.x - pad) * scale));
  const top = Math.max(0, Math.floor((rect.y - pad) * scale));
  const right = Math.min(imgW, Math.ceil((rect.x + rect.w + pad) * scale));
  const bottom = Math.min(imgH, Math.ceil((rect.y + rect.h + pad) * scale));
  const width = right - left;
  const height = bottom - top;
  if (width <= 0 || height <= 0) return null;
  ensureSafeOutputDir(path.dirname(outPath), true);
  const cropBuf = await sharp(pngBuf, { limitInputPixels: MAX_INPUT_PIXELS })
    .extract({ left, top, width, height })
    .png()
    .toBuffer();
  writeAtomicFile(outPath, cropBuf, 0o600);
  return outPath;
}
