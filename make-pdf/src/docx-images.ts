/**
 * DOCX image guard and remote-image inliner. Filters and normalizes <img>
 * sources before handing HTML to html-to-docx:
 *   1. Defense-in-depth ICNS drop (kept additively from #2753 even though
 *      html-to-docx 2.0.0 now imports fixed external image-size >= 2.2.0).
 *   2. Unreadable/unsupported inline image filtering: when html-to-docx 2.0.0
 *      cannot measure an image, its console.warn prints the full raw src
 *      (data URI or signed remote URL) to stderr, bypassing --quiet and
 *      silently skipping under --strict.
 *   3. Bounded remote-image inlining (--allow-network): fetches permitted
 *      http(s) images with timeout, status check, byte cap, redacted warnings,
 *      and --strict enforcement so html-to-docx never performs unbounded bare
 *      fetch() calls or logs raw signed URLs. Offline mode blocks all http(s)
 *      sources (including unquoted attributes) before html-to-docx runs.
 *
 * After the tag pass, guardDocxImages re-parses the HTML with the same
 * html-to-vdom and minifyHTMLString logic html-to-docx 2.0.0 uses and fails
 * closed if any surviving <img> hides an ICNS, unreadable, or remote image.
 */
import HTMLToVDOM from "html-to-vdom";
import { imageSize } from "image-size";
import { StrictModeError } from "./diagram-prepass";

/** html-to-docx's base64 data-URI pattern, shared by prepareImage and buildImage. */
const DATA_URI = /^data:([A-Za-z-+\/]+);base64,(.+)$/;
/** Matches comments, style/script blocks (skipped), or an <img> tag (group 1). */
const HTML_IMG_SCAN = /<!--[\s\S]*?-->|<style\b[\s\S]*?<\/style>|<script\b[\s\S]*?<\/script>|(<img\b[^>]*>)/gi;
const MAX_CONCURRENT_REMOTE_FETCHES = 6;

const INLINE_TAGS = new Set([
  "a", "abbr", "b", "bdi", "bdo", "cite", "code", "data", "del", "dfn",
  "em", "font", "i", "img", "ins", "kbd", "mark", "q", "s", "samp", "small",
  "span", "strike", "strong", "sub", "sup", "time", "u", "var",
]);

/** Matches html-to-docx 2.0.0's IMAGE_MIME_TYPES table. */
const IMAGE_MIME_TYPES: Record<string, string> = {
  bmp: "image/bmp",
  dds: "image/vnd.ms-dds",
  gif: "image/gif",
  heif: "image/heif",
  ico: "image/vnd.microsoft.icon",
  jp2: "image/jp2",
  jpg: "image/jpeg",
  jxl: "image/jxl",
  ktx: "image/ktx",
  png: "image/png",
  pnm: "image/x-portable-anymap",
  psd: "image/vnd.adobe.photoshop",
  svg: "image/svg+xml",
  tga: "image/x-tga",
  tiff: "image/tiff",
  webp: "image/webp",
};

const REMOTE_IMAGE_TIMEOUT_MS = 15_000;
const MAX_REMOTE_IMAGE_BYTES = 25 * 1024 * 1024;

interface ImgNode { tagName?: string; properties?: { src?: unknown }; children?: ImgNode[] }

interface AttrSpan {
  fullStart: number;
  fullEnd: number;
}

const toVdom = HTMLToVDOM({
  VNode: function (this: ImgNode, tagName: string, properties: ImgNode["properties"], children: ImgNode[]) {
    Object.assign(this, { tagName, properties, children });
  },
  VText: function () {},
});

function tryDecode(text: string): string | null {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}

function isHttpUrl(src: string): boolean {
  try {
    const { protocol } = new URL(src);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

function redactUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return "<invalid-url>";
  }
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_CODES = new Int16Array(128).fill(-1);
for (let i = 0; i < 64; i += 1) BASE64_CODES[BASE64_ALPHABET.charCodeAt(i)] = i;
BASE64_CODES["-".charCodeAt(0)] = 62;
BASE64_CODES["_".charCodeAt(0)] = 63;
const BASE64_PADDING = "=".charCodeAt(0);

/** Mirrors html-to-docx 2.0.0's base64ToBytes (ignores code units >= 128). */
function base64ToBytes(input: string): Uint8Array {
  const bytes = new Uint8Array(Math.floor((input.length * 3) / 4) + 3);
  let length = 0;
  let accumulator = 0;
  let bits = 0;
  for (let i = 0; i < input.length; i += 1) {
    const charCode = input.charCodeAt(i);
    if (charCode === BASE64_PADDING) break;
    const value = charCode < 128 ? BASE64_CODES[charCode] : -1;
    if (value >= 0) {
      accumulator = ((accumulator << 6) | value) & 0xffffff;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        bytes[length] = (accumulator >> bits) & 255;
        length += 1;
      }
    }
  }
  return bytes.subarray(0, length);
}

function isIcnsBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x69 && bytes[1] === 0x63 && bytes[2] === 0x6e && bytes[3] === 0x73;
}

function isIcns(base64: string | null | undefined): boolean {
  if (base64 == null) return false;
  if (isIcnsBytes(base64ToBytes(base64))) return true;
  const normalized = base64.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(normalized, "base64").toString("ascii", 0, 4) === "icns";
}

function measureSafely(base64: string | null | undefined): boolean {
  if (!base64) return false;
  try {
    const { width, height } = imageSize(base64ToBytes(base64));
    return typeof width === "number" && typeof height === "number";
  } catch {
    return false;
  }
}

/**
 * Quote-aware attribute scanner for a single <img ...> tag matched by IMG_TAG.
 * Detects tags truncated mid-quote (e.g. alt=">") so the caller defers them to
 * the whole-document html-to-vdom pass, and collects exact spans of real src
 * attributes without ever matching "src=" inside another attribute's value.
 */
function scanImgAttrs(tag: string): { unclosed: boolean; srcSpans: AttrSpan[] } {
  const srcSpans: AttrSpan[] = [];
  let i = 4; // skip "<img"
  const len = tag.length;
  while (i < len) {
    while (i < len && /\s/.test(tag[i])) i += 1;
    if (i >= len || tag[i] === ">") break;
    if (tag[i] === "/" && tag[i + 1] === ">") break;

    const fullStart = i;
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(tag[i])) i += 1;
    const name = tag.slice(nameStart, i).toLowerCase();
    if (!name) {
      i += 1;
      continue;
    }

    let j = i;
    while (j < len && /\s/.test(tag[j])) j += 1;
    if (tag[j] === "=") {
      j += 1;
      while (j < len && /\s/.test(tag[j])) j += 1;
      if (tag[j] === '"' || tag[j] === "'") {
        const quote = tag[j];
        const close = tag.indexOf(quote, j + 1);
        if (close === -1) return { unclosed: true, srcSpans: [] };
        i = close + 1;
      } else {
        while (j < len && !/[\s>]/.test(tag[j])) j += 1;
        i = j;
      }
    } else {
      i = j;
    }

    if (name === "src") srcSpans.push({ fullStart, fullEnd: i });
  }
  return { unclosed: false, srcSpans };
}

function replaceImgSrc(tag: string, srcSpans: AttrSpan[], newSrc: string): string {
  if (srcSpans.length === 0) return tag;
  let out = "";
  let cursor = 0;
  for (let idx = 0; idx < srcSpans.length; idx += 1) {
    const span = srcSpans[idx];
    out += tag.slice(cursor, span.fullStart);
    if (idx === 0) out += `src="${newSrc}"`;
    cursor = span.fullEnd;
  }
  out += tag.slice(cursor);
  return out;
}

function parsedTagSrc(tag: string): unknown {
  for (const src of imgSources(toVdom(minify(tag)))) return src;
  return undefined;
}

type ImageVerdict = "ok" | "icns" | "unreadable" | "remote-blocked";

/**
 * Classifies an <img> src across html-to-docx 2.0.0's image call sites:
 * prepareImage matches raw src and URI-decodes the payload; buildImage
 * URI-decodes the whole src, matches that, and sizes the payload as is;
 * buildLeafRun/createMediaFile URI-decodes once more and requires a MIME slash.
 */
function classifyImageSrc(src: unknown, allowNetwork: boolean): ImageVerdict {
  if (typeof src !== "string") return "unreadable";
  const raw = src.match(DATA_URI);
  const rawPayload = raw ? tryDecode(raw[2]) : null;
  const decodedSrc = tryDecode(src);
  const decodedMatch = decodedSrc?.match(DATA_URI) ?? null;
  const decodedPayload = decodedMatch?.[2] ?? null;
  const doubleDecoded = decodedSrc ? tryDecode(decodedSrc) : null;
  const doubleMatch = doubleDecoded?.match(DATA_URI) ?? null;

  if ((raw && isIcns(rawPayload)) || isIcns(decodedPayload)) return "icns";
  if (isHttpUrl(src)) return allowNetwork ? "ok" : "remote-blocked";

  if (
    !raw ||
    !raw[1].includes("/") ||
    !measureSafely(rawPayload) ||
    !decodedSrc ||
    !decodedMatch ||
    !decodedMatch[1].includes("/") ||
    !measureSafely(decodedPayload) ||
    !doubleMatch ||
    !doubleMatch[1].includes("/")
  ) {
    return "unreadable";
  }
  return "ok";
}

function tagNameAt(html: string, index: number): string | undefined {
  return /^<\/?([a-zA-Z][\w-]*)/.exec(html.slice(index, index + 64))?.[1]?.toLowerCase();
}

/** Mirrors html-to-docx 2.0.0's minifyHTMLString so the re-parse sees the string it parses. */
function minify(html: string): string {
  return html
    .replace(/\n/g, " ")
    .replace(/\r/g, " ")
    .replace(/\r\n/g, " ")
    .replace(/[\t]+</g, "<")
    .replace(/>[\t ]+</g, (match, offset, source) => {
      const before = tagNameAt(source, source.lastIndexOf("<", offset));
      const after = tagNameAt(source, offset + match.length - 1);
      return before && after && INLINE_TAGS.has(before) && INLINE_TAGS.has(after) ? "> <" : "><";
    })
    .replace(/>[\t ]+$/g, ">")
    .split(/(<pre[\s>][\s\S]*?<\/pre>)/i)
    .map((part, index) => (index % 2 ? part : part.replace(/[\t ]{2,}/g, " ")))
    .join("");
}

function* imgSources(nodes: ImgNode | ImgNode[]): Generator<unknown> {
  for (const node of Array.isArray(nodes) ? nodes : [nodes]) {
    if (node.tagName === "img") yield node.properties?.src;
    if (node.children) yield* imgSources(node.children);
  }
}

async function readBoundedBytes(response: Response): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_REMOTE_IMAGE_BYTES) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    return buf.byteLength <= MAX_REMOTE_IMAGE_BYTES ? buf : null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_REMOTE_IMAGE_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function fetchRemoteImageDataUri(url: string): Promise<string | null> {
  try {
    const fetchUrl = url.replace(/&amp;/g, "&");
    const response = await fetch(fetchUrl, { signal: AbortSignal.timeout(REMOTE_IMAGE_TIMEOUT_MS) });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    if (response.url && !isHttpUrl(response.url)) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const bytes = await readBoundedBytes(response);
    if (!bytes || bytes.byteLength === 0 || isIcnsBytes(bytes)) return null;
    const { width, height, type } = imageSize(bytes);
    const mime = type ? IMAGE_MIME_TYPES[type] : undefined;
    if (!mime || typeof width !== "number" || typeof height !== "number") return null;
    return `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
  } catch {
    return null;
  }
}

/**
 * Fetches and inlines permitted http(s) <img> tags before DOCX conversion so
 * html-to-docx never runs bare fetch() or writes signed URLs to stderr.
 */
export async function inlineRemoteDocxImages(
  html: string,
  warn: (msg: string) => void,
  opts?: { strict?: boolean },
): Promise<string> {
  const strict = opts?.strict === true;
  const matches: Array<{ start: number; end: number; tag: string; src: string; spans: AttrSpan[] }> = [];
  const urls = new Set<string>();

  for (const match of html.matchAll(HTML_IMG_SCAN)) {
    const tag = match[1];
    if (!tag) continue;
    const start = match.index ?? 0;
    const scan = scanImgAttrs(tag);
    if (scan.unclosed || scan.srcSpans.length === 0) continue;
    const src = parsedTagSrc(tag);
    if (typeof src === "string" && isHttpUrl(src)) {
      matches.push({ start, end: start + tag.length, tag, src, spans: scan.srcSpans });
      urls.add(src);
    }
  }
  if (matches.length === 0) return html;

  const queue = [...urls];
  const fetched = new Map<string, string | null>();
  const workers = Array.from({ length: Math.min(MAX_CONCURRENT_REMOTE_FETCHES, queue.length) }, async () => {
    while (queue.length > 0) {
      const url = queue.shift();
      if (url !== undefined) fetched.set(url, await fetchRemoteImageDataUri(url));
    }
  });
  await Promise.all(workers);

  let out = "";
  let cursor = 0;
  for (const item of matches) {
    out += html.slice(cursor, item.start);
    const dataUri = fetched.get(item.src);
    if (dataUri) {
      out += replaceImgSrc(item.tag, item.spans, dataUri);
    } else {
      const redacted = redactUrl(item.src);
      const msg = `docx: skipped remote image that could not be loaded (${redacted})`;
      if (strict) throw new StrictModeError(msg + " — re-run without --strict or fix the URL");
      warn(msg);
    }
    cursor = item.end;
  }
  out += html.slice(cursor);
  return out;
}

export function guardDocxImages(
  html: string,
  warn: (msg: string) => void,
  opts?: { strict?: boolean; allowNetwork?: boolean },
): string {
  const strict = opts?.strict === true;
  const allowNetwork = opts?.allowNetwork === true;
  const guarded = html.replace(HTML_IMG_SCAN, (full, tag: string | undefined) => {
    if (!tag) return full;
    const scan = scanImgAttrs(tag);
    if (scan.unclosed) return tag;
    const verdict = classifyImageSrc(parsedTagSrc(tag), allowNetwork);
    if (verdict === "ok") return tag;
    if (verdict === "icns") {
      const msg = "docx: dropped an ICNS image (unsupported format blocked by guard)";
      if (strict) throw new StrictModeError(msg + " — re-run without --strict or remove it");
      warn(msg);
      return "";
    }
    if (verdict === "remote-blocked") {
      const msg = "docx: blocked a remote image (offline posture)";
      if (strict) throw new StrictModeError(msg + " — re-run without --strict or pass --allow-network");
      warn(msg);
      return "";
    }
    const msg = "docx: dropped an unreadable or unsupported inline image";
    if (strict) throw new StrictModeError(msg + " — re-run without --strict or fix the image");
    warn(msg);
    return "";
  });
  for (const src of imgSources(toVdom(minify(guarded)))) {
    const verdict = classifyImageSrc(src, allowNetwork);
    if (verdict === "icns") {
      const msg = "docx: an <img> tag hides an ICNS image; convert or remove it";
      throw strict ? new StrictModeError(msg) : new Error(msg);
    }
    if (verdict === "remote-blocked") {
      const msg = "docx: an <img> tag hides a remote image; simplify its attributes or remove it";
      throw strict ? new StrictModeError(msg) : new Error(msg);
    }
    if (verdict === "unreadable") {
      const msg = "docx: an <img> tag hides an unreadable or unsupported inline image; convert or remove it";
      throw strict ? new StrictModeError(msg) : new Error(msg);
    }
  }
  return guarded;
}
