/**
 * DOCX image guard. Filters inline <img> sources before handing HTML to
 * html-to-docx:
 *   1. Defense-in-depth ICNS drop (kept additively from #2753 even though
 *      html-to-docx 2.0.0 now imports fixed external image-size >= 2.2.0).
 *   2. Unreadable/unsupported inline image filtering: when html-to-docx 2.0.0
 *      cannot measure an inline image, its console.warn prints the full raw
 *      data-URI src to stderr (bypassing --quiet and --strict). Dropping or
 *      rejecting unmeasurable inline images here prevents private base64 image
 *      bytes from ever reaching stderr.
 *
 * After the regex pass, guardDocxImages re-parses the HTML with the same
 * html-to-vdom and minifyHTMLString logic html-to-docx 2.0.0 uses and fails
 * closed if any surviving <img> hides an ICNS or unreadable inline image.
 */
import HTMLToVDOM from "html-to-vdom";
import { imageSize } from "image-size";
import { StrictModeError } from "./diagram-prepass";

/** html-to-docx's base64 data-URI pattern, shared by prepareImage and buildImage. */
const DATA_URI = /^data:([A-Za-z-+\/]+);base64,(.+)$/;
const IMG_TAG = /<img\b[^>]*>/gi;
const SRC_ATTR = /(?:^|\s)src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;

const INLINE_TAGS = new Set([
  "a", "abbr", "b", "bdi", "bdo", "cite", "code", "data", "del", "dfn",
  "em", "font", "i", "img", "ins", "kbd", "mark", "q", "s", "samp", "small",
  "span", "strike", "strong", "sub", "sup", "time", "u", "var",
]);

interface ImgNode { tagName?: string; properties?: { src?: unknown }; children?: ImgNode[] }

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

function hasUnclosedQuote(tag: string): boolean {
  let quote: string | null = null;
  for (let i = 0; i < tag.length; i += 1) {
    const ch = tag[i];
    if (quote === null) {
      if (ch === "\"" || ch === "'") quote = ch;
    } else if (ch === quote) {
      quote = null;
    }
  }
  return quote !== null;
}

type ImageVerdict = "ok" | "icns" | "unreadable";

/**
 * Classifies an <img> src across html-to-docx 2.0.0's image call sites:
 * prepareImage matches raw src and URI-decodes the payload; buildImage
 * URI-decodes the whole src, matches that, and sizes the payload as is;
 * createMediaFile requires a slash in the MIME type and decodes once more.
 */
function classifyImageSrc(src: unknown): ImageVerdict {
  if (typeof src !== "string") return "unreadable";
  const raw = src.match(DATA_URI);
  const rawPayload = raw ? tryDecode(raw[2]) : null;
  const decodedSrc = tryDecode(src);
  const decodedMatch = decodedSrc?.match(DATA_URI) ?? null;
  const decodedPayload = decodedMatch?.[2] ?? null;

  if ((raw && isIcns(rawPayload)) || isIcns(decodedPayload)) return "icns";
  if (isHttpUrl(src)) return "ok";

  if (
    !raw ||
    !raw[1].includes("/") ||
    !measureSafely(rawPayload) ||
    !decodedSrc ||
    !decodedMatch ||
    !decodedMatch[1].includes("/") ||
    !measureSafely(decodedPayload) ||
    tryDecode(decodedSrc) === null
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

export function guardDocxImages(
  html: string,
  warn: (msg: string) => void,
  opts?: { strict?: boolean },
): string {
  const strict = opts?.strict === true;
  const guarded = html.replace(IMG_TAG, (tag) => {
    if (hasUnclosedQuote(tag)) return tag;
    const src = tag.match(SRC_ATTR);
    const rawAttr = src?.[1] ?? src?.[2] ?? src?.[3];
    const verdict = classifyImageSrc(rawAttr?.replace(/[\r\n]/g, " "));
    if (verdict === "ok") return tag;
    if (verdict === "icns") {
      const msg = "docx: dropped an ICNS image (unsupported format blocked by guard)";
      if (strict) throw new StrictModeError(msg + " — re-run without --strict or remove it");
      warn(msg);
      return "";
    }
    const msg = "docx: dropped an unreadable or unsupported inline image";
    if (strict) throw new StrictModeError(msg + " — re-run without --strict or fix the image");
    warn(msg);
    return "";
  });
  for (const src of imgSources(toVdom(minify(guarded)))) {
    const verdict = classifyImageSrc(src);
    if (verdict === "icns") {
      const msg = "docx: an <img> tag hides an ICNS image; convert or remove it";
      throw strict ? new StrictModeError(msg) : new Error(msg);
    }
    if (verdict === "unreadable") {
      const msg = "docx: an <img> tag hides an unreadable or unsupported inline image; convert or remove it";
      throw strict ? new StrictModeError(msg) : new Error(msg);
    }
  }
  return guarded;
}
