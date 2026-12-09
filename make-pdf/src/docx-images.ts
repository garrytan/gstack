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

function decodeBase64(base64: string): Buffer {
  const normalized = base64.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(normalized, "base64");
}

function isIcns(base64: string | null | undefined): boolean {
  return base64 != null && decodeBase64(base64).toString("ascii", 0, 4) === "icns";
}

function measureSafely(base64: string | null | undefined): boolean {
  if (!base64) return false;
  try {
    const { width, height } = imageSize(decodeBase64(base64));
    return typeof width === "number" && typeof height === "number";
  } catch {
    return false;
  }
}

type ImageVerdict = "ok" | "icns" | "unreadable";

/**
 * Classifies an <img> src across both html-to-docx 2.0.0 call sites:
 * prepareImage matches raw src and URI-decodes the payload; buildImage
 * URI-decodes the whole src, matches that, and sizes the payload as is.
 */
function classifyImageSrc(src: unknown): ImageVerdict {
  if (typeof src !== "string") return "ok";
  const raw = src.match(DATA_URI);
  const rawPayload = raw ? tryDecode(raw[2]) : null;
  const decodedSrc = tryDecode(src);
  const decodedPayload = decodedSrc?.match(DATA_URI)?.[2] ?? null;

  if ((raw && isIcns(rawPayload)) || isIcns(decodedPayload)) return "icns";
  if (isHttpUrl(src)) return "ok";

  if (!raw || !measureSafely(rawPayload) || !decodedSrc || !measureSafely(decodedPayload)) {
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
    const src = tag.match(SRC_ATTR);
    const verdict = classifyImageSrc(src?.[1] ?? src?.[2] ?? src?.[3]);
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
